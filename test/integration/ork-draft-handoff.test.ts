import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { isOrkHandoffAssigneeEligible } from "../../src/ork/claim-human-actions";
import { requirePool, resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const HANDOFF_B24 = { head: 881_992_150, other: 881_992_151 } as const;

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

  async function refreshHandoffUsers(): Promise<void> {
    if (!users.head?.id || !users.other?.id) return;
    const ours = [users.head.id, users.other.id];
    const b24s = [HANDOFF_B24.head, HANDOFF_B24.other];
    await db.query(
      `UPDATE ork_profiles SET b24_user_id = NULL
        WHERE b24_user_id = ANY($1::bigint[]) AND NOT (user_id = ANY($2::uuid[]))`,
      [b24s, ours],
    );
    await db.query(
      `UPDATE users SET b24_user_id = NULL
        WHERE b24_user_id = ANY($1::bigint[]) AND NOT (id = ANY($2::uuid[]))`,
      [b24s, ours],
    );
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', $2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=$2, active=TRUE`,
      [users.head.id, HANDOFF_B24.head],
    );
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_executor', $2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_executor', b24_user_id=$2, active=TRUE`,
      [users.other.id, HANDOFF_B24.other],
    );
    await db.query(`UPDATE users SET b24_user_id = $2, status = 'active' WHERE id = $1::uuid`, [users.head.id, HANDOFF_B24.head]);
    await db.query(`UPDATE users SET b24_user_id = $2, status = 'active' WHERE id = $1::uuid`, [users.other.id, HANDOFF_B24.other]);
  }

  async function assertHandoffAssigneesReady(): Promise<void> {
    const pool = requirePool();
    assert.ok(await isOrkHandoffAssigneeEligible(pool, users.other!.id));
    assert.ok(await isOrkHandoffAssigneeEligible(pool, users.head!.id));
  }

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    await resetPoolForTests();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    delete process.env.ORK_MESSENGER_DELIVERY_ENABLED;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });

    const headEmail = "ork-draft-ho-head@test.local";
    const otherEmail = "ork-draft-ho-other@test.local";
    const head = await createTestUser({ databaseUrl: url, email: headEmail, password: PASSWORD, fullName: "Head", role: "manager" });
    const other = await createTestUser({ databaseUrl: url, email: otherEmail, password: PASSWORD, fullName: "Other", role: "manager" });
    users.head = { id: head.id, email: headEmail };
    users.other = { id: other.id, email: otherEmail };
    await refreshHandoffUsers();

    const { createApp } = await import("../../src/server");
    app = createApp();
    await assertHandoffAssigneesReady();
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

  beforeEach(async () => {
    await refreshHandoffUsers();
    await assertHandoffAssigneesReady();
    await db.query(`DELETE FROM ork_claim_draft_handoff WHERE claim_id = $1::uuid AND draft_kind = 'client_reply'`, [claimId]);
  });

  after(async () => {
    await db?.end();
    await resetPoolForTests();
  });

  it("hands off draft and returns", async () => {
    const res = await lk("post", `/claims/${claimId}/drafts/client_reply/reassign`, "head").send({ user_id: users.other!.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const back = await lk("post", `/claims/${claimId}/drafts/client_reply/reassign`, "head").send({ return_to_self: true });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const ev = await db.query(`SELECT kind FROM ork_claim_events WHERE claim_id=$1::uuid AND kind LIKE 'draft_handoff%'`, [claimId]);
    assert.ok((ev.rowCount ?? 0) >= 1);
  });
});