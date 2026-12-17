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
const taskId = 1100540;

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

function claimBody(tid: number, top = true) {
  return {
    b24_task_id: tid,
    claim_no: String(tid),
    client: { name: `Клиент ${tid}` },
    manager: { name: "Менеджер", b24_id: 881100 },
    category: "VH",
    stage: "P4",
    test_mode: true,
    amount_estimate: 250_000,
    client_is_top: top,
    client_is_key: true,
  };
}

async function createPendingApproval(question: string, b24TaskId: number): Promise<string> {
  const appr = await agent("post", "/approvals").send({
    claim_b24_task_id: b24TaskId,
    stage: "P4",
    section: "ork",
    object_type: "claim",
    agent_code: "coordinator",
    question,
    options: ["ok", "no"],
    due_at: new Date(Date.now() + 86400000).toISOString(),
    priority: "normal",
  });
  assert.equal(appr.status, 201);
  return appr.body.approval_id as string;
}

describe("ORK approval route sync M8", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });
    setOrkWebhookFetchForTests((async () => new Response("{}", { status: 200 })) as typeof fetch);

    for (const [key, role, ork, name] of [
      ["admin", "admin", null, "Admin"],
      ["director1", "director", null, "Директор Один"],
      ["director2", "director", null, "Директор Два"],
      ["head", "manager", "ork_head", "Руководитель"],
      ["lazukin", "manager", "ork_executor", "Лазукин Петр"],
      ["spec", "manager", "ork_executor", "Специалист"],
      ["rop", "manager", "ork_head", "РОП Тестовый"],
    ] as const) {
      const email = `ork-m8-${key}@test.local`;
      const u = await createTestUser({
        databaseUrl: url,
        email,
        password: PASSWORD,
        fullName: name,
        role: role as "admin",
      });
      users[key] = { id: u.id, email };
      if (key === "rop") await db.query(`UPDATE users SET role='rop' WHERE id=$1::uuid`, [u.id]);
      if (ork) {
        await db.query(
          `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, $2, $3, TRUE)
           ON CONFLICT (user_id) DO UPDATE SET ork_role=$2, active=TRUE`,
          [u.id, ork, 88420 + Object.keys(users).length],
        );
      }
    }
    let b24 = 884300;
    for (const key of Object.keys(users)) {
      b24 += 1;
      await db.query(`UPDATE users SET b24_user_id=$2 WHERE id=$1::uuid`, [users[key]!.id, b24]);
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

    await lk("put", "/settings/approvals/P4", "admin").send({ approver_kind: "role", approver_role: "director" }).expect(200);
    await lk("put", "/settings/approvals-second", "admin").send({
      approver_kind: "role",
      approver_role: "rop",
      on_threshold: true,
      on_top_or_key: true,
      on_repeat: true,
    }).expect(200);
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.query(`UPDATE users SET status='active' WHERE role='director'`);
    await db.end();
    await resetPoolForTests();
  });

  it("H1: answered slot1 untouched after step reset — ROP decides", async () => {
    const tid = taskId;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    assert.equal(put.status, 201);
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("H1 Лазукин", tid);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.lazukin!.id } })
      .expect(200);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.lazukin! })
      .send({ decision: "ok", comment: "лазукин" })
      .expect(200);
    const dirBefore = await db.query<{ closed_without_decision: boolean }>(
      `SELECT closed_without_decision FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
      [aid, users.director2!.id],
    );
    assert.equal(dirBefore.rowCount, 1);
    assert.equal(dirBefore.rows[0]!.closed_without_decision, true);
    await lk("delete", `/claims/${claimId}/approval-route/P4`, "head").expect(200);
    const dirAfter = await db.query(
      `SELECT closed_without_decision, decision FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
      [aid, users.director2!.id],
    );
    assert.equal(dirAfter.rows[0]!.closed_without_decision, true);
    assert.equal(dirAfter.rows[0]!.decision, null);
    const ropOpen = await db.query(
      `SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision`,
      [aid, users.rop!.id],
    );
    assert.equal(ropOpen.rowCount, 1);
    const dirDeny = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director2! })
      .send({ decision: "no" });
    assert.equal(dirDeny.status, 409);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.rop! })
      .send({ decision: "no", comment: "роп нет" })
      .expect(200);
    const st = await db.query<{ status: string; decision: string }>(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "decided");
    assert.equal(st.rows[0]!.decision, "no");
    const decisions = await db.query<{ decision: string }>(
      `SELECT decision FROM ork_approval_approvers WHERE approval_id=$1 AND decision IS NOT NULL ORDER BY approver_slot`,
      [aid],
    );
    assert.equal(decisions.rowCount, 2);
    assert.equal(decisions.rows[0]!.decision, "ok");
    assert.equal(decisions.rows[1]!.decision, "no");
  });

  it("H1: same through PUT restore path", async () => {
    const tid = taskId + 1;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("H1 PUT", tid);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.lazukin!.id } })
      .expect(200);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.lazukin! })
      .send({ decision: "ok" })
      .expect(200);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "role", approver_role: "director" } })
      .expect(200);
    const dirRow = await db.query(
      `SELECT closed_without_decision, decision FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
      [aid, users.director2!.id],
    );
    assert.equal(dirRow.rowCount, 1);
    assert.equal(dirRow.rows[0]!.closed_without_decision, true);
    const ropOpen = await db.query(
      `SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision`,
      [aid, users.rop!.id],
    );
    assert.equal(ropOpen.rowCount, 1);
  });

  it("H2: slot2-only edit keeps slot1 peers open", async () => {
    const tid = taskId + 2;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid, false));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("H2 peers", tid);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "role", approver_role: "ork_specialist" } })
      .expect(200);
    const open0 = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=1 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.ok(Number(open0.rows[0]!.n) >= 2);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot2: { approver_kind: "user", approver_user_id: users.head!.id } })
      .expect(200);
    const open1 = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=1 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.equal(open0.rows[0]!.n, open1.rows[0]!.n);
    const resame = await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "role", approver_role: "ork_specialist" } });
    assert.equal(resame.status, 200);
    assert.match(String(resame.body.message), /Правок на этом шаге не было/i);
    const specDec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.spec! })
      .send({ decision: "ok" });
    assert.equal(specDec.status, 200);
  });

  it("H2: default slot2 open count unchanged when only slot1 touched", async () => {
    const tid = taskId + 3;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("H2 slot2 peers", tid);
    const d2open = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND approver_slot=2 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.ok(Number(d2open.rows[0]!.n) >= 1);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.head!.id } })
      .expect(200);
    const d2after = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND approver_slot=2 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.equal(d2open.rows[0]!.n, d2after.rows[0]!.n);
    await lk("delete", `/claims/${claimId}/approval-route/P4`, "head").expect(200);
    const d2reset = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND approver_slot=2 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.equal(d2open.rows[0]!.n, d2reset.rows[0]!.n);
  });

  it("H3: second ok, empty slot1 rule, directors off → 422 unchanged", async () => {
    const tid = taskId + 4;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("H3 empty", tid);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.rop! })
      .send({ decision: "ok" })
      .expect(200);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.head!.id } })
      .expect(200);
    await db.query(`UPDATE users SET status='disabled' WHERE role='director'`);
    const apprBefore = await db.query(
      `SELECT user_id::text, approver_slot, decision, closed_without_decision FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY user_id`,
      [aid],
    );
    const eventsBefore = await db.query(`SELECT COUNT(*)::int AS n FROM ork_claim_events WHERE claim_id=$1::uuid`, [claimId]);
    const outboxBefore = await db.query(`SELECT COUNT(*)::int AS n FROM ork_agent_webhook_outbox WHERE delivery_id LIKE $1`, [`${aid}:%`]);
    const auditBefore = await db.query(`SELECT COUNT(*)::int AS n FROM ork_audit_log WHERE target=$1`, [aid]);
    const route = await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "role", approver_role: "director" } });
    assert.equal(route.status, 422);
    const apprAfter = await db.query(
      `SELECT user_id::text, approver_slot, decision, closed_without_decision FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY user_id`,
      [aid],
    );
    assert.deepEqual(apprAfter.rows, apprBefore.rows);
    assert.equal((await db.query(`SELECT status FROM ork_approvals WHERE id=$1`, [aid])).rows[0]!.status, "pending");
    const eventsAfter = await db.query(`SELECT COUNT(*)::int AS n FROM ork_claim_events WHERE claim_id=$1::uuid`, [claimId]);
    assert.equal(eventsAfter.rows[0]!.n, eventsBefore.rows[0]!.n);
    const outboxAfter = await db.query(`SELECT COUNT(*)::int AS n FROM ork_agent_webhook_outbox WHERE delivery_id LIKE $1`, [`${aid}:%`]);
    assert.equal(outboxAfter.rows[0]!.n, outboxBefore.rows[0]!.n);
    const auditAfter = await db.query(`SELECT COUNT(*)::int AS n FROM ork_audit_log WHERE target=$1`, [aid]);
    assert.equal(auditAfter.rows[0]!.n, auditBefore.rows[0]!.n);
    await db.query(`UPDATE users SET status='active' WHERE role='director'`);
  });

  it("H3: second ok, explicit slot1 none finalizes", async () => {
    const tid = taskId + 5;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("H3 none", tid);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.rop! })
      .send({ decision: "ok" })
      .expect(200);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({ slot1: { approver_kind: "none" } }).expect(200);
    const st = await db.query(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "decided");
    assert.equal(st.rows[0]!.decision, "ok");
  });

  it("H3: with directors — director asked first after second answered", async () => {
    const tid = taskId + 6;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("H3 dir", tid);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.rop! })
      .send({ decision: "ok" })
      .expect(200);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "role", approver_role: "director" } })
      .expect(200);
    const dirOpen = await db.query(
      `SELECT 1 FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id
        WHERE aa.approval_id=$1 AND u.role='director' AND aa.decision IS NULL AND NOT aa.closed_without_decision`,
      [aid],
    );
    assert.ok(dirOpen.rowCount);
    assert.equal((await db.query(`SELECT status FROM ork_approvals WHERE id=$1`, [aid])).rows[0]!.status, "pending");
  });
});