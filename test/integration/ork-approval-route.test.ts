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
    let b24 = 881200;
    for (const key of ["admin", "director", "head", "spec"] as const) {
      b24 += 1;
      await db.query(`UPDATE users SET b24_user_id=$2 WHERE id=$1::uuid`, [users[key]!.id, b24]);
      await db.query(
        `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
         VALUES ($1::uuid, 'ork_executor', $2, TRUE)
         ON CONFLICT (user_id) DO UPDATE SET b24_user_id=$2, active=TRUE`,
        [users[key]!.id, b24],
      );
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
    assert.ok(appr.status === 200 || appr.status === 201, JSON.stringify(appr.body));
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
    assert.ok(appr.status === 200 || appr.status === 201);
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

  it("PUT unknown action code returns 404", async () => {
    const r = await lk("put", `/claims/${claimId}/approval-route/NO_SUCH`, "head").send({
      slot1: { approver_kind: "role", approver_role: "director" },
    });
    assert.equal(r.status, 404);
  });

  it("category «Без подтверждения» auto-decides agent approval", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await lk("put", "/settings/approvals/P4/category/VH", "admin").send({ approver_kind: "none" }).expect(200);
    const appr = await agent("post", "/approvals").send({
      claim_b24_task_id: taskId,
      stage: "P4",
      section: "ork",
      object_type: "claim",
      agent_code: "coordinator",
      question: "Авто VH",
      options: ["ok"],
      due_at: new Date(Date.now() + 86400000).toISOString(),
      priority: "normal",
    });
    assert.equal(appr.status, 201);
    assert.equal(appr.body.status, "decided");
    const decided = await db.query(`SELECT decision, status FROM ork_approvals WHERE id=$1`, [appr.body.approval_id]);
    assert.equal(decided.rows[0]!.status, "decided");
    assert.equal(decided.rows[0]!.decision, "ok");
    const people = await db.query(
      `SELECT COUNT(*)::int AS n FROM ork_approval_approvers WHERE approval_id=$1`,
      [appr.body.approval_id],
    );
    assert.equal(people.rows[0]!.n, 0);
  });

  it("DELETE category rule inherits general («Как общий»)", async () => {
    await lk("put", "/settings/approvals/P4", "admin").send({ approver_kind: "role", approver_role: "director" }).expect(200);
    await lk("put", "/settings/approvals/P4/category/VH", "admin")
      .send({ approver_kind: "user", approver_user_id: users.admin!.id }).expect(200);
    await lk("delete", "/settings/approvals/P4/category/VH", "admin").expect(200);
    const appr = await agent("post", "/approvals").send({
      claim_b24_task_id: taskId,
      stage: "P4",
      section: "ork",
      object_type: "claim",
      agent_code: "coordinator",
      question: "После сброса категории",
      options: ["ok"],
      due_at: new Date(Date.now() + 86400000).toISOString(),
      priority: "normal",
    });
    assert.ok(appr.status === 200 || appr.status === 201);
    const rows = await db.query(`SELECT user_id::text FROM ork_approval_approvers WHERE approval_id=$1`, [appr.body.approval_id]);
    assert.equal(rows.rows[0]!.user_id, users.director!.id);
  });

  it("GET path lists only approval steps for branch", async () => {
    const path = await lk("get", `/claims/${claimId}/approval-route`, "head");
    assert.equal(path.status, 200);
    const codes = (path.body.steps as Array<{ action_code: string }>).map((s) => s.action_code);
    assert.ok(codes.includes("P4"));
    assert.ok(!codes.includes("M1"), `unexpected M1 in path: ${codes.join(",")}`);
  });

  it("removed approver gets 409 on decision", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await lk("put", "/settings/approvals/P4", "admin").send({ approver_kind: "user", approver_user_id: users.admin!.id }).expect(200);
    const appr = await agent("post", "/approvals").send({
      claim_b24_task_id: taskId,
      stage: "P4",
      section: "ork",
      object_type: "claim",
      agent_code: "coordinator",
      question: "Переназначение",
      options: ["ok"],
      due_at: new Date(Date.now() + 86400000).toISOString(),
      priority: "normal",
    });
    assert.equal(appr.status, 201);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.director!.id } }).expect(200);
    const dec = await request(app)
      .post(`/api/ork/approvals/${appr.body.approval_id}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.admin! })
      .send({ decision: "ok" });
    assert.equal(dec.status, 409);
    const inbox = await lk("get", "/inbox", "admin");
    assert.equal(inbox.body.items.length, 0);
  });

  it("first «Без подтверждения» keeps second approver pending", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "none" },
      slot2: { approver_kind: "user", approver_user_id: users.admin!.id },
    }).expect(200);
    const appr = await agent("post", "/approvals").send({
      claim_b24_task_id: taskId,
      stage: "P4",
      section: "ork",
      object_type: "claim",
      agent_code: "coordinator",
      question: "Второй ждёт",
      options: ["ok"],
      due_at: new Date(Date.now() + 86400000).toISOString(),
      priority: "normal",
    });
    assert.equal(appr.status, 201);
    assert.equal(appr.body.status, "pending");
    const rows = await db.query<{ user_id: string; approver_slot: number }>(
      `SELECT user_id::text, approver_slot FROM ork_approval_approvers WHERE approval_id=$1`,
      [appr.body.approval_id],
    );
    assert.equal(rows.rowCount, 1);
    assert.equal(rows.rows[0]!.approver_slot, 2);
    assert.equal(rows.rows[0]!.user_id, users.admin!.id);
  });

  it("rejects invalid user id and foreign action code on path", async () => {
    const badUser = await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "user", approver_user_id: "00000000-0000-4000-8000-000000009999" },
    });
    assert.equal(badUser.status, 422);
    const badAction = await lk("put", `/claims/${claimId}/approval-route/DECISION`, "head").send({
      slot1: { approver_kind: "role", approver_role: "director" },
    });
    assert.equal(badAction.status, 422);
    const badDel = await lk("delete", `/claims/${claimId}/approval-route/DECISION`, "head");
    assert.equal(badDel.status, 422);
  });

  it("rejects invalid user on general and category approval settings", async () => {
    const badGen = await lk("put", "/settings/approvals/P4", "admin").send({
      approver_kind: "user",
      approver_user_id: "00000000-0000-4000-8000-000000009999",
    });
    assert.equal(badGen.status, 422);
    const badCat = await lk("put", "/settings/approvals/P4/category/VH", "admin").send({
      approver_kind: "user",
      approver_user_id: "00000000-0000-4000-8000-000000009999",
    });
    assert.equal(badCat.status, 422);
  });

  it("broken general rule escalates to active director", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await lk("put", "/settings/approvals/P4", "admin")
      .send({ approver_kind: "user", approver_user_id: users.admin!.id }).expect(200);
    await db.query(`UPDATE users SET status='disabled' WHERE id=$1::uuid`, [users.admin!.id]);
    const appr = await agent("post", "/approvals").send({
      claim_b24_task_id: taskId,
      stage: "P4",
      section: "ork",
      object_type: "claim",
      agent_code: "coordinator",
      question: "Сломанное общее",
      options: ["ok"],
      due_at: new Date(Date.now() + 86400000).toISOString(),
      priority: "normal",
    });
    assert.equal(appr.status, 201);
    assert.equal(appr.body.status, "pending");
    const rows = await db.query(`SELECT user_id::text FROM ork_approval_approvers WHERE approval_id=$1`, [appr.body.approval_id]);
    assert.ok(rows.rows.some((r) => r.user_id === users.director!.id));
    await db.query(`UPDATE users SET status='active' WHERE id=$1::uuid`, [users.admin!.id]);
    await lk("put", "/settings/approvals/P4", "admin").send({ approver_kind: "role", approver_role: "director" }).expect(200);
  });

  it("route edit with broken primary does not auto-close pending approval", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const brokenUser = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: "ork-route-broken@test.local",
      password: PASSWORD,
      fullName: "Сломанный согласующий",
      role: "manager",
    });
    await lk("put", "/settings/approvals/P4", "admin").send({ approver_kind: "role", approver_role: "director" }).expect(200);
    const appr = await agent("post", "/approvals").send({
      claim_b24_task_id: taskId,
      stage: "P4",
      section: "ork",
      object_type: "claim",
      agent_code: "coordinator",
      question: "Ждёт директора",
      options: ["ok"],
      due_at: new Date(Date.now() + 86400000).toISOString(),
      priority: "normal",
    });
    assert.equal(appr.status, 201);
    await lk("put", "/settings/approvals/P4", "admin")
      .send({ approver_kind: "user", approver_user_id: brokenUser.id }).expect(200);
    await db.query(`UPDATE users SET status='disabled' WHERE id=$1::uuid`, [brokenUser.id]);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot2: { approver_kind: "user", approver_user_id: users.head!.id } }).expect(200);
    const st = await db.query(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [appr.body.approval_id]);
    assert.equal(st.rows[0]!.status, "pending");
    assert.equal(st.rows[0]!.decision, null);
    await lk("put", "/settings/approvals/P4", "admin").send({ approver_kind: "role", approver_role: "director" }).expect(200);
  });

  it("late colleague gets already decided, not reassigned", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await lk("put", "/settings/approvals/P4", "admin")
      .send({ approver_kind: "role", approver_role: "director" }).expect(200);
    const appr = await agent("post", "/approvals").send({
      claim_b24_task_id: taskId,
      stage: "P4",
      section: "ork",
      object_type: "claim",
      agent_code: "coordinator",
      question: "Два директора",
      options: ["ok"],
      due_at: new Date(Date.now() + 86400000).toISOString(),
      priority: "normal",
    });
    const aid = appr.body.approval_id as string;
    await db.query(
      `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason, approver_slot)
       SELECT $1, $2::uuid, 'ork_head', 'rule', 1 WHERE NOT EXISTS (
         SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid
       )`,
      [aid, users.head!.id],
    );
    const first = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director! })
      .send({ decision: "ok" });
    assert.equal(first.status, 200);
    const late = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.head! })
      .send({ decision: "ok" });
    assert.equal(late.status, 409);
    assert.match(String(late.body?.error?.message ?? late.body?.message ?? ""), /уже принято/i);
  });
});