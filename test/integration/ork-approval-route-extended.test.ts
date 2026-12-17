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
let claimId = "";
const taskId = 1100410;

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

function claimBody(tid: number) {
  return {
    b24_task_id: tid,
    claim_no: String(tid),
    client: { name: `Клиент ${tid}` },
    manager: { name: "Менеджер", b24_id: 881100 },
    category: "VH",
    stage: "P4",
    test_mode: true,
    amount_estimate: 250_000,
    client_is_key: true,
  };
}

async function createPendingApproval(question: string): Promise<string> {
  const appr = await agent("post", "/approvals").send({
    claim_b24_task_id: taskId,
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
  assert.equal(appr.body.status, "pending");
  return appr.body.approval_id as string;
}

describe("ORK approval route (extended)", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });
    setOrkWebhookFetchForTests((async () => new Response("{}", { status: 200 })) as typeof fetch);

    for (const [key, role, ork] of [
      ["admin", "admin", null],
      ["director", "director", null],
      ["head", "manager", "ork_head"],
      ["spec", "manager", "ork_executor"],
    ] as const) {
      const email = `ork-route-ext-${key}@test.local`;
      const u = await createTestUser({
        databaseUrl: url,
        email,
        password: PASSWORD,
        fullName: key === "head" ? "Облучкова Ксения" : `ORK ext ${key}`,
        role: role as "admin",
      });
      users[key] = { id: u.id, email };
      if (ork) {
        await db.query(
          `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, $2, $3, TRUE)
           ON CONFLICT (user_id) DO UPDATE SET ork_role=$2, active=TRUE`,
          [u.id, ork, 88120 + Object.keys(users).length],
        );
      }
    }
    let b24 = 881400;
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
    await db.end();
    await resetPoolForTests();
  });

  it("route message names first none and second role", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "none" },
    }).expect(200);
    const res = await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot2: { approver_kind: "role", approver_role: "rop" },
    });
    assert.equal(res.status, 200);
    assert.match(String(res.body.message), /первый: без подтверждения,\s*второй: РОП/i);
  });

  it("conditional second with first none does not auto-decide", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "none" },
    }).expect(200);
    const aid = await createPendingApproval("Второй по ключу");
    const rows = await db.query<{ user_id: string; approver_slot: number }>(
      `SELECT user_id::text, approver_slot FROM ork_approval_approvers WHERE approval_id=$1 AND NOT closed_without_decision`,
      [aid],
    );
    assert.equal(rows.rowCount, 1);
    assert.equal(rows.rows[0]!.approver_slot, 2);
    const st = await db.query(`SELECT status FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "pending");
  });

  it("reassign open request to user and role keeps due_at and prior decision", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const aid = await createPendingApproval("Срок и комментарий");
    const dueBefore = (await db.query<{ due_at: Date }>(`SELECT due_at FROM ork_approvals WHERE id=$1`, [aid])).rows[0]!.due_at;
  await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.admin!.id } }).expect(200);
    let due = (await db.query<{ due_at: Date }>(`SELECT due_at FROM ork_approvals WHERE id=$1`, [aid])).rows[0]!.due_at;
    assert.equal(dueBefore.toISOString(), due.toISOString());
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.admin! })
      .send({ decision: "ok", comment: "вижу" });
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "role", approver_role: "orp" } });
    const decided = await db.query<{ comment: string | null; decision: string }>(
      `SELECT comment, decision FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
      [aid, users.admin!.id],
    );
    assert.equal(decided.rows[0]!.decision, "ok");
    assert.equal(decided.rows[0]!.comment, "вижу");
    due = (await db.query<{ due_at: Date }>(`SELECT due_at FROM ork_approvals WHERE id=$1`, [aid])).rows[0]!.due_at;
    assert.equal(dueBefore.toISOString(), due.toISOString());
  });

  it("reset step and reset all with open request", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const aid = await createPendingApproval("Перед сбросом");
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.head!.id } }).expect(200);
    await lk("delete", `/claims/${claimId}/approval-route/P4`, "head").expect(200);
    const st1 = await db.query(`SELECT status FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st1.rows[0]!.status, "pending");
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.admin!.id } }).expect(200);
    await lk("delete", `/claims/${claimId}/approval-route`, "head").expect(200);
    const st2 = await db.query(`SELECT status FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st2.rows[0]!.status, "pending");
  });

  it("removed approver restored on route can decide again", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const aid = await createPendingApproval("Вернуть снятого");
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.admin!.id } }).expect(200);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.head!.id } }).expect(200);
    let dec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.admin! })
      .send({ decision: "ok" });
    assert.equal(dec.status, 409);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.admin!.id } }).expect(200);
    dec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.admin! })
      .send({ decision: "ok" });
    assert.equal(dec.status, 200);
  });

  it("approver who is deputy of removed principal can still decide", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await db.query(
      `INSERT INTO user_work_settings (user_id, absent, deputy_user_id) VALUES ($1::uuid, TRUE, $2::uuid)
       ON CONFLICT (user_id) DO UPDATE SET absent=TRUE, deputy_user_id=$2::uuid`,
      [users.director!.id, users.head!.id],
    );
    const aid = await createPendingApproval("Заместитель и согласующий");
    await db.query(
      `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason, approver_slot)
       VALUES ($1, $2::uuid, 'ork_head', 'claim', 1)
       ON CONFLICT (approval_id, user_id) DO NOTHING`,
      [aid, users.head!.id],
    );
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.admin!.id } }).expect(200);
    const dec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.head! })
      .send({ decision: "ok" });
    assert.equal(dec.status, 200);
    await db.query(`UPDATE user_work_settings SET absent=FALSE, deputy_user_id=NULL WHERE user_id=$1::uuid`, [users.director!.id]);
  });

  it("removed-only deputy cannot decide (409 reassigned)", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await db.query(
      `INSERT INTO user_work_settings (user_id, absent, deputy_user_id) VALUES ($1::uuid, TRUE, $2::uuid)
       ON CONFLICT (user_id) DO UPDATE SET absent=TRUE, deputy_user_id=$2::uuid`,
      [users.spec!.id, users.admin!.id],
    );
    const aid = await createPendingApproval("Только снятый зам");
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.spec!.id } }).expect(200);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.head!.id } }).expect(200);
    const dec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.admin! })
      .send({ decision: "ok" });
    assert.equal(dec.status, 409);
    await db.query(`UPDATE user_work_settings SET absent=FALSE, deputy_user_id=NULL WHERE user_id=$1::uuid`, [users.spec!.id]);
  });

  it("syncs all open approvals for one action", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const a1 = await createPendingApproval("Параллель 1");
    const a2 = await createPendingApproval("Параллель 2");
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.admin!.id } }).expect(200);
    for (const id of [a1, a2]) {
      const open = await db.query(
        `SELECT 1 FROM ork_approval_approvers aa WHERE aa.approval_id=$1 AND aa.user_id=$2::uuid AND NOT aa.closed_without_decision`,
        [id, users.admin!.id],
      );
      assert.ok(open.rowCount);
    }
  });

  it("done step rejects PUT and DELETE with 409", async () => {
    await db.query(`UPDATE ork_claims SET stage='P5' WHERE id=$1::uuid`, [claimId]);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, payload) VALUES ($1::uuid, 'claim_stage_human', 'P5', '{"stage":"P5"}'::jsonb)`,
      [claimId],
    );
    const put = await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "role", approver_role: "director" },
    });
    assert.equal(put.status, 409);
    const del = await lk("delete", `/claims/${claimId}/approval-route/P4`, "head");
    assert.equal(del.status, 409);
    await db.query(`UPDATE ork_claims SET stage='P4' WHERE id=$1::uuid`, [claimId]);
  });

  it("adds approval step not on default path (mechanical M2)", async () => {
    const tid2 = taskId + 50;
    const body = { ...claimBody(tid2), stage: "M2", claim_type: "mechanical" };
    const put = await agent("put", `/claims/${tid2}`).send(body);
    assert.equal(put.status, 201);
    const freshId = put.body.claim_id as string;
    await lk("put", `/claims/${freshId}/approval-route/M2`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.spec!.id } }).expect(200);
    const path = await lk("get", `/claims/${freshId}/approval-route`, "head");
    const codes = (path.body.steps as Array<{ action_code: string }>).map((s) => s.action_code);
    assert.ok(codes.includes("M2"));
    const rows = await db.query(`SELECT action_code FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [freshId]);
    assert.ok(rows.rows.some((r) => r.action_code === "M2"));
  });

  it("route auto-ok outbox event has required fields", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const aid = await createPendingApproval("Авто из пути");
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "none" }, slot2: { approver_kind: "none" } }).expect(200);
    const row = await db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ork_agent_webhook_outbox WHERE delivery_id=$1`,
      [`${aid}:route_auto_ok`],
    );
    assert.ok(row.rowCount);
    const p = row.rows[0]!.payload;
    assert.ok(p.stage_title);
    assert.equal(p.comment, "");
    assert.ok(p.decided_by);
    assert.equal(p.channel, "lk");
    assert.ok(Array.isArray(p.approvals));
    assert.equal(p.edited_draft_text, null);
  });
});