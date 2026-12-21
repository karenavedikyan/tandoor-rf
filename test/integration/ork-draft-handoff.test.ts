import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const users: Record<string, { id: string; email: string }> = {};
const cookies: Record<string, string> = {};

function agent(method: "put", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "post", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

describe("ORK draft handoff", { concurrency: false }, () => {
  let claimId = "";
  const taskId = 1100502;

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });

    const headEmail = "ork-draft-ho-head@test.local";
    const otherEmail = "ork-draft-ho-other@test.local";
    const head = await createTestUser({ databaseUrl: url, email: headEmail, password: PASSWORD, fullName: "Head", role: "manager" });
    const other = await createTestUser({ databaseUrl: url, email: otherEmail, password: PASSWORD, fullName: "Other", role: "manager" });
    users.head = { id: head.id, email: headEmail };
    users.other = { id: other.id, email: otherEmail };
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active) VALUES ($1::uuid, 'ork_head', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', active=TRUE`,
      [head.id],
    );

    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const key of Object.keys(users)) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
        email: users[key]!.email,
        password: PASSWORD,
      });
      assert.equal(res.status, 200, `login ${key}`);
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }

    await agent("put", `/claims/${taskId}`).send({
      b24_task_id: taskId,
      claim_no: String(taskId),
      client: { name: "Клиент" },
      manager: { name: "Менеджер", b24_id: 881101 },
      category: "VH",
      stage: "P4",
      drafts: [{ kind: "client_reply", text: "Текст" }],
      test_mode: true,
    });
    const claim = await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    claimId = claim.rows[0]!.id;
  });

  after(async () => {
    await db?.end();
  });

  it("hands off draft and returns", async () => {
    const res = await lk("post", `/claims/${claimId}/drafts/client_reply/reassign`, "head").send({ user_id: users.other!.id });
    assert.equal(res.status, 200);
    const back = await lk("post", `/claims/${claimId}/drafts/client_reply/reassign`, "head").send({ return_to_self: true });
    assert.equal(back.status, 200);
    const ev = await db.query(`SELECT kind FROM ork_claim_events WHERE claim_id=$1::uuid AND kind LIKE 'draft_handoff%'`, [claimId]);
    assert.ok((ev.rowCount ?? 0) >= 1);
  });
});