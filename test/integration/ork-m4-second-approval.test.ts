import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
let db: Pool;
let app: express.Application;
let firstId = "";
let secondId = "";

function agent(method: "put" | "post", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

async function slots(taskId: number, amount: number, extra: Record<string, unknown> = {}) {
  const put = await agent("put", `/claims/${taskId}`).send({
    b24_task_id: taskId,
    claim_no: String(taskId),
    client: { name: `Клиент ${taskId}` },
    manager: { name: "Менеджер", b24_id: 881101 },
    category: "VH",
    stage: "M4",
    test_mode: true,
    amount_estimate: amount,
    ...extra,
  });
  assert.equal(put.status, 201);
  const appr = await agent("post", "/approvals").send({
    claim_b24_task_id: taskId,
    stage: "M4",
    section: "ork",
    object_type: "claim",
    agent_code: "coordinator",
    question: "Списать за счёт компании?",
    options: ["ok", "no"],
    due_at: new Date(Date.now() + 86400000).toISOString(),
    priority: "normal",
  });
  assert.equal(appr.status, 201, JSON.stringify(appr.body));
  const r = await db.query<{ user_id: string; approver_slot: number }>(
    `SELECT user_id::text, approver_slot FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY approver_slot`,
    [appr.body.approval_id],
  );
  return r.rows.map((row) => [row.approver_slot, row.user_id]);
}

describe("ORK M4 second approval by threshold", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });
    setOrkWebhookFetchForTests((async () => new Response("{}", { status: 200 })) as typeof fetch);
    const make = async (key: string, role: "admin" | "director") =>
      (await createTestUser({
        databaseUrl: url,
        email: `ork-m4-${key}@test.local`,
        password: "StrongPass123!",
        fullName: `M4 ${key}`,
        role,
      })).id;
    firstId = await make("first", "admin");
    secondId = await make("second", "director");
    await db.query(`UPDATE users SET b24_user_id=884501 WHERE id=$1::uuid`, [firstId]);
    await db.query(`UPDATE users SET b24_user_id=884502 WHERE id=$1::uuid`, [secondId]);
    await db.query(
      `UPDATE ork_approval_rules SET approver_kind='user', approver_user_id=$1::uuid, approver_role=NULL, broken=FALSE WHERE action_code='M4'`,
      [firstId],
    );
    await db.query(
      `UPDATE ork_approval_second_rule SET approver_kind='user', approver_user_id=$1::uuid, approver_role=NULL,
         on_threshold=TRUE, on_top_or_key=TRUE, on_repeat=TRUE WHERE id=1`,
      [secondId],
    );
    await db.query(`UPDATE ork_settings SET second_approver_threshold_rub=20000 WHERE id=1`);
    const { createApp } = await import("../../src/server");
    app = createApp();
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  it("adds the second approver from the threshold", async () => {
    assert.deepEqual(await slots(1100901, 20000), [[1, firstId], [2, secondId]]);
  });

  it("keeps one approver below the threshold, even for a key client", async () => {
    assert.deepEqual(await slots(1100902, 19999, { client_is_key: true }), [[1, firstId]]);
  });
});
