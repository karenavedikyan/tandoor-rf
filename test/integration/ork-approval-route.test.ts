import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const users: Record<string, { id: string; email: string }> = {};
const cookies: Record<string, string> = {};

function agent(method: "put" | "post", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "put" | "delete" | "post", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

function claimBody(taskId: number, category = "VH") {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId),
    client: { name: `Клиент ${taskId}` },
    manager: { name: "Менеджер", b24_id: 881100 },
    category,
    stage: "P4",
    test_mode: true,
  };
}

describe("ORK approval route", { concurrency: false }, () => {
  let claimId = "";
  const taskId = 1100401;

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });
    setOrkWebhookFetchForTests((async () => new Response("{}", { status: 200 })) as typeof fetch);

    for (const [key, role, ork] of [["admin", "admin", null], ["director", "director", null], ["head", "manager", "ork_head"], ["spec", "manager", "ork_executor"]] as const) {
      const email = `ork-route-${key}@test.local`;
      const u = await createTestUser({ databaseUrl: url, email, password: PASSWORD, fullName: `ORK ${key}`, role: role as "admin" });
      users[key] = { id: u.id, email };
      if (ork) {
        await db.query(
          `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, $2, $3, TRUE)
           ON CONFLICT (user_id) DO UPDATE SET ork_role=$2, active=TRUE`,
          [u.id, ork, 88110 + Object.keys(users).length],
        );
      }
    }

    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const key of Object.keys(users)) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
        email: users[key]!.email,
        password: PASSWORD,
      });
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }

    const put = await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    assert.equal(put.status, 201);
    claimId = put.body.claim_id as string;
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  it("resolve order: claim overrides category over general", async () => {
    const userId = users.director!.id;
    await lk("put", "/settings/approvals/P4", "admin").send({ approver_kind: "role", approver_role: "director" }).expect(200);
    await lk("put", "/settings/approvals/P4/category/VH", "admin")
      .send({ approver_kind: "user", approver_user_id: users.admin!.id }).expect(200);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: userId } }).expect(200);

    const appr = await agent("post", "/approvals").send({
      claim_b24_task_id: taskId,
      stage: "P4",
      section: "ork",
      object_type: "claim",
      agent_code: "coordinator",
      question: "Тест P4",
      options: ["ok", "no", "edit"],
      due_at: new Date(Date.now() + 86400000).toISOString(),
      priority: "normal",
    });
    assert.equal(appr.status, 200, JSON.stringify(appr.body));
    const rows = await db.query(`SELECT user_id::text FROM ork_approval_approvers WHERE approval_id=$1`, [appr.body.approval_id]);
    assert.equal(rows.rows[0]!.user_id, userId);
  });

  it("category rule applies when no claim override", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await lk("put", "/settings/approvals/P4/category/VH", "admin")
      .send({ approver_kind: "user", approver_user_id: users.admin!.id }).expect(200);
    const appr = await agent("post", "/approvals").send({
      claim_b24_task_id: taskId,
      stage: "P4",
      section: "ork",
      object_type: "claim",
      agent_code: "coordinator",
      question: "Категория VH",
      options: ["ok"],
      due_at: new Date(Date.now() + 86400000).toISOString(),
      priority: "normal",
    });
    assert.equal(appr.status, 200);
    const rows = await db.query(`SELECT user_id::text FROM ork_approval_approvers WHERE approval_id=$1`, [appr.body.approval_id]);
    assert.equal(rows.rows[0]!.user_id, users.admin!.id);
  });

  it("clears category rules when general set to none", async () => {
    await lk("put", "/settings/approvals/M2/category/MK", "director")
      .send({ approver_kind: "role", approver_role: "rop" }).expect(200);
    await lk("put", "/settings/approvals/M2", "director").send({ approver_kind: "none" }).expect(200);
    const n = await db.query(`SELECT COUNT(*)::int AS n FROM ork_approval_category_rules WHERE action_code='M2'`);
    assert.equal(n.rows[0]!.n, 0);
  });

  it("specialist cannot change route; head can read", async () => {
    const denied = await lk("put", `/claims/${claimId}/approval-route/P4`, "spec")
      .send({ slot1: { approver_kind: "role", approver_role: "director" } });
    assert.equal(denied.status, 403);
    const view = await lk("get", `/claims/${claimId}/approval-route`, "spec");
    assert.equal(view.status, 200);
    assert.equal(view.body.can_edit, false);
  });

  it("writes audit on category change and route event on claim path", async () => {
    await lk("put", "/settings/approvals/F1/category/HW", "admin")
      .send({ approver_kind: "role", approver_role: "logistic" }).expect(200);
    const audit = await db.query(
      `SELECT category FROM ork_approval_rule_audit WHERE target='F1' AND category='HW' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(audit.rowCount, 1);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "role", approver_role: "ork_specialist" } }).expect(200);
    const ev = await db.query(`SELECT kind FROM ork_claim_events WHERE claim_id=$1::uuid AND kind='approval_route_changed'`, [claimId]);
    assert.ok(ev.rowCount >= 1);
  });

  it("settings list exposes by_category on actions", async () => {
    const r = await lk("get", "/settings/approvals", "admin");
    const p4 = (r.body.actions as Array<{ code: string; by_category: Record<string, unknown> }>).find((a) => a.code === "P4");
    assert.ok(p4?.by_category);
  });

  it("DELETE claim route restores default resolution", async () => {
    await lk("delete", `/claims/${claimId}/approval-route/P4`, "head").expect(200);
    const left = await db.query(`SELECT COUNT(*)::int AS n FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    assert.equal(left.rows[0]!.n, 0);
  });
});