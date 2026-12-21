import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { isOrkHandoffAssigneeEligible } from "../../src/ork/claim-human-actions";
import { requirePool, resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
/** Dedicated B24 ids (unique index on users.b24_user_id and ork_profiles.b24_user_id). */
const HANDOFF_B24 = { head: 881_991_150, other: 881_991_151 } as const;

let db: Pool;
let app: express.Application;
const users: Record<string, { id: string; email: string }> = {};
const cookies: Record<string, string> = {};

function agent(method: "put" | "post", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "post", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

function approvalBody(taskId: number) {
  return {
    claim_b24_task_id: taskId,
    stage: "P4",
    approver_roles: ["ork_head"],
    approver_b24_ids: [HANDOFF_B24.head],
    question: "Согласовать ответ?",
    options: ["ok", "no", "edit"],
    amount: 0,
    due_at: new Date(Date.now() + 86400000).toISOString(),
    priority: "normal",
  };
}

describe("ORK approval reassign", { concurrency: false }, () => {
  let claimId = "";
  let approvalId = "";
  const taskId = 1100501;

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
    setOrkWebhookFetchForTests((async () => new Response("{}", { status: 200 })) as typeof fetch);

    const headEmail = "ork-reassign-head@test.local";
    const otherEmail = "ork-reassign-other@test.local";
    const adminEmail = "ork-reassign-admin@test.local";
    const head = await createTestUser({ databaseUrl: url, email: headEmail, password: PASSWORD, fullName: "Head", role: "manager" });
    const other = await createTestUser({ databaseUrl: url, email: otherEmail, password: PASSWORD, fullName: "Other", role: "manager" });
    const admin = await createTestUser({ databaseUrl: url, email: adminEmail, password: PASSWORD, fullName: "Admin", role: "admin" });
    users.head = { id: head.id, email: headEmail };
    users.other = { id: other.id, email: otherEmail };
    users.admin = { id: admin.id, email: adminEmail };
    await refreshHandoffUsers();

    const { createApp } = await import("../../src/server");
    app = createApp();
    await assertHandoffAssigneesReady();
    for (const key of Object.keys(users)) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
        email: users[key]!.email,
        password: PASSWORD,
      });
      assert.equal(res.status, 200, `login failed for ${key}: ${JSON.stringify(res.body)}`);
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
      assert.ok(cookies[key], `missing session cookie for ${key}`);
    }

    await agent("put", `/claims/${taskId}`).send({
      b24_task_id: taskId,
      claim_no: String(taskId),
      client: { name: "Клиент" },
      manager: { name: "Менеджер", b24_id: 881100 },
      category: "VH",
      stage: "P4",
      test_mode: true,
    });
    const claim = await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    claimId = claim.rows[0]!.id;

    await refreshHandoffUsers();
    const ap = await agent("post", "/approvals").send(approvalBody(taskId));
    assert.equal(ap.status, 201);
    approvalId = ap.body.approval_id as string;
    await ensurePendingApproverIsHead();
    await assertPendingApproverIsHead("after approval create");
  });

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

  async function assertPendingApproverIsHead(label: string): Promise<void> {
    const r = await db.query<{ user_id: string }>(
      `SELECT user_id::text FROM ork_approval_approvers
        WHERE approval_id = $1 AND decision IS NULL AND NOT closed_without_decision
        ORDER BY approver_slot LIMIT 1`,
      [approvalId],
    );
    assert.equal(
      r.rows[0]?.user_id,
      users.head!.id,
      `${label}: pending approver must be head (got ${r.rows[0]?.user_id ?? "none"})`,
    );
  }

  /** Verify targets the API will accept (same rule as approval-reassign). */
  async function assertHandoffAssigneesReady(): Promise<void> {
    const pool = requirePool();
    assert.ok(await isOrkHandoffAssigneeEligible(pool, users.other!.id), "handoff target must be eligible via app pool");
    assert.ok(await isOrkHandoffAssigneeEligible(pool, users.head!.id), "approver must be eligible via app pool");
  }

  beforeEach(async () => {
    await refreshHandoffUsers();
    await assertHandoffAssigneesReady();
  });

  async function ensurePendingApproverIsHead(): Promise<void> {
    const r = await db.query<{ user_id: string }>(
      `SELECT user_id::text FROM ork_approval_approvers
        WHERE approval_id = $1 AND decision IS NULL AND NOT closed_without_decision
        ORDER BY approver_slot LIMIT 1`,
      [approvalId],
    );
    const uid = r.rows[0]?.user_id;
    if (uid && uid !== users.head!.id) {
      await db.query(
        `UPDATE ork_approval_approvers SET user_id = $2::uuid, handed_off_by = NULL, handed_off_at = NULL
          WHERE approval_id = $1 AND decision IS NULL AND NOT closed_without_decision`,
        [approvalId, users.head!.id],
      );
    }
  }

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db?.end();
    await resetPoolForTests();
  });

  it("approver transfers to other and returns self", async () => {
    await ensurePendingApproverIsHead();
    await assertPendingApproverIsHead("before transfer");
    const res = await lk("post", `/approvals/${approvalId}/reassign`, "head").send({ user_id: users.other!.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  const back = await lk("post", `/approvals/${approvalId}/reassign`, "head").send({ return_to_self: true });
    assert.equal(back.status, 200);
    const pending = await db.query<{ user_id: string }>(
      `SELECT user_id::text FROM ork_approval_approvers WHERE approval_id=$1 AND decision IS NULL AND NOT closed_without_decision`,
      [approvalId],
    );
    assert.equal(pending.rows[0]?.user_id, users.head!.id);
  });

  it("409 when already decided", async () => {
    await lk("post", `/approvals/${approvalId}/decision`, "head").send({ decision: "ok", comment: "" });
    const res = await lk("post", `/approvals/${approvalId}/reassign`, "admin").send({ user_id: users.other!.id });
    assert.equal(res.status, 409);
  });

  it("manual remind and timeline event", async () => {
    const task2 = 1100503;
    await agent("put", `/claims/${task2}`).send({
      b24_task_id: task2,
      claim_no: String(task2),
      client: { name: "Клиент" },
      manager: { name: "Менеджер", b24_id: 881102 },
      category: "VH",
      stage: "P4",
      test_mode: true,
    });
    const ap = await agent("post", "/approvals").send({ ...approvalBody(task2), claim_b24_task_id: task2 });
    assert.equal(ap.status, 201);
    const apId = ap.body.approval_id as string;
    await lk("post", `/approvals/${apId}/reassign`, "head").send({ user_id: users.other!.id });
    const rem = await lk("post", `/approvals/${apId}/remind`, "head").send({});
    assert.equal(rem.status, 200);
    const ev = await db.query(`SELECT kind FROM ork_claim_events WHERE approval_id=$1 AND kind='approval_reminded_manual'`, [apId]);
    assert.equal(ev.rowCount, 1);
  });
});