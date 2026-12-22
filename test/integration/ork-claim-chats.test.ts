import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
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

  after(async () => {
    await db.end();
  });

  it("common group feed loads important and all views", async () => {
    const claimId = "00000000-0000-4000-8000-000000000207";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, current_agent_code, responsible_user_id)
       VALUES ($1::uuid, '207', 'Клиент', 900207, 'P1', true, 'coordinator', $2::uuid)`,
      [claimId, executorId],
    );
    const commonId = await ensureCommonThread(db, claimId);
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, author_role_label, text, message_kind)
       VALUES ($1::uuid, $2, 'P1', 'human', 'Исполнитель', 'исполнитель ОРК', 'вопрос человека', 'user')`,
      [claimId, commonId],
    );
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, author_role_label, agent_code, text, message_kind)
       VALUES ($1::uuid, $2, 'P1', 'agent', 'Координатор', 'агент', 'coordinator', 'ответ агента', 'user')`,
      [claimId, commonId],
    );
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, actor_label, text, payload)
       VALUES ($1::uuid, 'comment', 'Система', 'Строка журнала', '{}'::jsonb)`,
      [claimId],
    );
    for (const view of ["important", "all"] as const) {
      const r = await lk("get", `/claim-chats/claims/${claimId}/threads/${commonId}/messages?view=${view}`, "exec");
      assert.equal(r.status, 200, `view=${view}`);
      assert.ok(Array.isArray(r.body.items), `view=${view}`);
      const texts = (r.body.items as Array<{ kind: string; message?: { text?: string }; journal?: { text?: string } }>)
        .map((i) => (i.kind === "journal" ? i.journal?.text : i.message?.text))
        .filter(Boolean);
      assert.ok(texts.includes("ответ агента"), `agent reply visible view=${view}`);
      assert.ok(texts.includes("вопрос человека"), `human msg view=${view}`);
      if (view === "all") assert.ok(texts.includes("Строка журнала") || r.body.items.some((i) => i.kind === "journal"));
    }
  });

  it("agent GET chat works without agent_code (block 1)", async () => {
    const claimId = "00000000-0000-4000-8000-000000000208";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, responsible_user_id)
       VALUES ($1::uuid, '208', 'Клиент', 900208, 'P1', true, $2::uuid)`,
      [claimId, executorId],
    );
    const commonId = await ensureCommonThread(db, claimId);
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
       VALUES ($1::uuid, $2, 'P1', 'human', 'Тест', 'привет', 'user')`,
      [claimId, commonId],
    );
    const res = await request(app)
      .get("/api/ork/v1/claims/900208/chat")
      .set({ Authorization: `Bearer ${AGENT_KEY}` });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.messages));
    assert.equal(res.body.messages.length, 1);
    assert.equal(res.body.messages[0].text, "привет");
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

  it("agent posts to common group without thread_members row", async () => {
    await db.query(
      `INSERT INTO ork_agents (code, section, title, active) VALUES ('coordinator', 'ork', 'Координатор', TRUE)
       ON CONFLICT (code) DO UPDATE SET active = TRUE`,
    );
    const claimId = "00000000-0000-4000-8000-000000000205";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, current_agent_code, responsible_user_id)
       VALUES ($1::uuid, '205', 'Клиент', 900205, 'P1', true, 'coordinator', $2::uuid)`,
      [claimId, executorId],
    );
    const res = await request(app)
      .post("/api/ork/v1/claims/900205/chat")
      .set({ Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" })
      .send({ agent_code: "coordinator", text: "Ответ агента" });
    assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.body));
    const commonId = await ensureCommonThread(db, claimId);
    const row = await db.query<{ thread_id: string; text: string }>(
      `SELECT thread_id::text, text FROM ork_claim_chat_messages WHERE claim_id = $1::uuid ORDER BY id DESC LIMIT 1`,
      [claimId],
    );
    assert.equal(row.rows[0]?.thread_id, String(commonId));
    assert.equal(row.rows[0]?.text, "Ответ агента");
  });

  it("db trigger assigns common thread when thread_id omitted", async () => {
    const claimId = "00000000-0000-4000-8000-000000000206";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, responsible_user_id)
       VALUES ($1::uuid, '206', 'Клиент', 900206, 'P1', true, $2::uuid)`,
      [claimId, executorId],
    );
    const commonId = await ensureCommonThread(db, claimId);
    const ins = await db.query<{ thread_id: string }>(
      `INSERT INTO ork_claim_chat_messages (claim_id, stage, author_kind, author_name, text)
       VALUES ($1::uuid, 'P1', 'human', 'Тест', 'без thread_id') RETURNING thread_id::text`,
      [claimId],
    );
    assert.equal(ins.rows[0]?.thread_id, String(commonId));
  });

  it("human POST thread message without Idempotency-Key and with replay", async () => {
    const claimId = "00000000-0000-4000-8000-000000000209";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, current_agent_code, responsible_user_id)
       VALUES ($1::uuid, '209', 'Клиент', 900209, 'P1', true, 'coordinator', $2::uuid)`,
      [claimId, executorId],
    );
    const commonId = await ensureCommonThread(db, claimId);
    const dmId = await ensureDmThread(db, claimId, executorId, "coordinator", executorId);
    const paths = [
      { label: "common", threadId: commonId, text: "в общую" },
      { label: "dm", threadId: dmId, text: "в личку" },
    ] as const;
    for (const p of paths) {
      const noKey = await lk(
        "post",
        `/claim-chats/claims/${claimId}/threads/${p.threadId}/messages`,
        "exec",
        { text: p.text },
      );
      assert.equal(noKey.status, 200, p.label);
      assert.ok(noKey.body.id > 0, p.label);
    }
    const idem = "ork-thread-post-replay-209";
    const withKey = await request(app)
      .post(`/api/ork/claim-chats/claims/${claimId}/threads/${commonId}/messages`)
      .set({
        Origin: ORIGIN,
        "Content-Type": "application/json",
        Cookie: cookies.exec!,
        "Idempotency-Key": idem,
      })
      .send({ text: "с ключом" });
    assert.equal(withKey.status, 200);
    const id1 = withKey.body.id as number;
    const replay = await request(app)
      .post(`/api/ork/claim-chats/claims/${claimId}/threads/${commonId}/messages`)
      .set({
        Origin: ORIGIN,
        "Content-Type": "application/json",
        Cookie: cookies.exec!,
        "Idempotency-Key": idem,
      })
      .send({ text: "с ключом" });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, id1);
  });

  it("agent GET chat returns 404 for foreign dm thread_id", async () => {
    const claimId = "00000000-0000-4000-8000-000000000210";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, responsible_user_id)
       VALUES ($1::uuid, '210', 'Клиент', 900210, 'P1', true, $2::uuid)`,
      [claimId, executorId],
    );
    const dmExec = await ensureDmThread(db, claimId, executorId, "coordinator", executorId);
    const dmOther = await ensureDmThread(db, claimId, otherId, "expert", otherId);
    const foreign = await request(app)
      .get(`/api/ork/v1/claims/900210/chat?thread_id=${dmOther}&agent_code=coordinator`)
      .set({ Authorization: `Bearer ${AGENT_KEY}` });
    assert.equal(foreign.status, 404);
    const own = await request(app)
      .get(`/api/ork/v1/claims/900210/chat?thread_id=${dmExec}&agent_code=coordinator`)
      .set({ Authorization: `Bearer ${AGENT_KEY}` });
    assert.equal(own.status, 200);
  });

  it("create group with only creator returns 422", async () => {
    const claimId = "00000000-0000-4000-8000-000000000211";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, current_agent_code, responsible_user_id)
       VALUES ($1::uuid, '211', 'Клиент', 900211, 'P1', true, 'coordinator', $2::uuid)`,
      [claimId, executorId],
    );
    const r = await lk("post", `/claim-chats/claims/${claimId}/groups`, "exec", {
      title: "Пустая",
      agent_codes: [],
      user_ids: [],
    });
    assert.equal(r.status, 422);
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