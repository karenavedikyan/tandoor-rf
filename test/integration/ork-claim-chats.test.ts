import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { ensureCommonThread, ensureDmThread } from "../../src/ork/claim-chat-threads";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const AGENT_TOKEN = "agent-webhook-token-123";

let db: Pool;
let app: express.Application;
let databaseUrl: string;
let executorId = "";
let otherId = "";
const cookies: Record<string, string> = {};
const hookBodies: Array<Record<string, unknown>> = [];

function lk(method: "get" | "post", path: string, who: string, body?: unknown) {
  const req = request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
  return body === undefined ? req : req.send(body);
}

describe("ork claim chats integration", { concurrency: false }, () => {
  before(async () => {
    databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true",
      ORK_AGENT_API_KEY: AGENT_KEY,
      AGENT_WEBHOOK_URL: "http://127.0.0.1:9/hook",
      AGENT_WEBHOOK_TOKEN: AGENT_TOKEN,
    });
    await resetPoolForTests();
    await prepareDatabase(databaseUrl);
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    await db.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    const exec = await createTestUser({
      databaseUrl,
      email: "ork-chats-exec@test.local",
      password: PASSWORD,
      fullName: "Исполнитель",
      role: "manager",
    });
    executorId = exec.id;
    const other = await createTestUser({
      databaseUrl,
      email: "ork-chats-other@test.local",
      password: PASSWORD,
      fullName: "Другой",
      role: "manager",
    });
    otherId = other.id;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active) VALUES ($1::uuid, 'ork_executor', TRUE), ($2::uuid, 'ork_executor', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [executorId, otherId],
    );
    const { createApp } = await import("../../src/server");
    app = createApp();
    setOrkWebhookFetchForTests(async (_url, init) => {
      hookBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("{}", { status: 200 });
    });
    for (const [key, email] of [
      ["exec", "ork-chats-exec@test.local"],
      ["other", "ork-chats-other@test.local"],
    ] as const) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN }).send({ email, password: PASSWORD });
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }
  });

  it("legacy chat route uses common thread", async () => {
    const claimId = "00000000-0000-4000-8000-000000000201";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, responsible_user_id)
       VALUES ($1::uuid, '201', 'Клиент', 900201, 'P1', true, $2::uuid)`,
      [claimId, executorId],
    );
    const commonId = await ensureCommonThread(db, claimId);
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text)
       VALUES ($1::uuid, $2, 'P1', 'human', 'Тест', 'legacy')`,
      [claimId, commonId],
    );
    const r = await lk("get", `/claims/${claimId}/chat`, "exec");
    assert.equal(r.status, 200);
    assert.equal(r.body.thread_id, commonId);
    assert.equal(r.body.messages.length, 1);
  });

  it("dm hidden from non-author", async () => {
    const claimId = "00000000-0000-4000-8000-000000000202";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, responsible_user_id)
       VALUES ($1::uuid, '202', 'Клиент', 900202, 'P1', true, $2::uuid)`,
      [claimId, executorId],
    );
    const dmId = await ensureDmThread(db, claimId, executorId, "coordinator", executorId);
    const denied = await lk("get", `/claim-chats/claims/${claimId}/threads/${dmId}/messages`, "other");
    assert.equal(denied.status, 404);
  });

  it("ensureCommonThread on claim without prior messages", async () => {
    const claimId = "00000000-0000-4000-8000-000000000204";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, responsible_user_id)
       VALUES ($1::uuid, '204', 'Клиент', 900204, 'P1', true, $2::uuid)`,
      [claimId, executorId],
    );
    const tid = await ensureCommonThread(db, claimId);
    assert.ok(tid > 0);
    const screen = await lk("get", `/claim-chats/claims/${claimId}`, "exec");
    assert.equal(screen.status, 200);
    assert.equal(screen.body.common_thread_id, tid);
  });

  it("post common chat sends claim.chat_message with thread", async () => {
    hookBodies.length = 0;
    const claimId = "00000000-0000-4000-8000-000000000203";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, current_agent_code, responsible_user_id)
       VALUES ($1::uuid, '203', 'Клиент', 900203, 'P1', true, 'coordinator', $2::uuid)`,
      [claimId, executorId],
    );
    const res = await lk("post", `/claims/${claimId}/chat`, "exec", { text: "Общая группа" });
    assert.equal(res.status, 200);
    await deliverDueAgentEvents(db);
    const ev = hookBodies.find((b) => b.event === "claim.chat_message") as { thread?: { kind: string } } | undefined;
    assert.ok(ev?.thread);
    assert.equal(ev.thread?.kind, "common");
  });
});