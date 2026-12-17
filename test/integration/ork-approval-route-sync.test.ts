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
const taskId = 1100520;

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

async function createPendingApproval(question: string, b24TaskId = taskId): Promise<string> {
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

describe("ORK approval route sync (open requests)", { concurrency: false }, () => {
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
      ["director1", "director", null],
      ["director2", "director", null],
      ["head", "manager", "ork_head"],
      ["rop", "manager", "ork_head"],
      ["peer", "manager", "ork_executor"],
    ] as const) {
      const email = `ork-route-sync-${key}@test.local`;
      const u = await createTestUser({
        databaseUrl: url,
        email,
        password: PASSWORD,
        fullName:
          key === "director1" ? "Директор Один"
            : key === "director2" ? "Директор Два"
              : key === "rop" ? "РОП Тестовый"
                : `Sync ${key}`,
        role: role as "admin",
      });
      users[key] = { id: u.id, email };
      if (key === "rop") {
        await db.query(`UPDATE users SET role='rop' WHERE id=$1::uuid`, [u.id]);
      }
      if (ork) {
        await db.query(
          `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, $2, $3, TRUE)
           ON CONFLICT (user_id) DO UPDATE SET ork_role=$2, active=TRUE`,
          [u.id, ork, 88220 + Object.keys(users).length],
        );
      }
    }
    let b24 = 882300;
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

  it("first ok awaiting second: Без второго finalizes with first decision, no director added", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const aid = await createPendingApproval("Ждём второго");
    const dec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director1! })
      .send({ decision: "ok", comment: "первый" });
    assert.equal(dec.status, 200);
    const route = await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot2: { approver_kind: "none" },
    });
    assert.equal(route.status, 200);
    const st = await db.query<{ status: string; decision: string }>(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "decided");
    assert.equal(st.rows[0]!.decision, "ok");
    const pending = await db.query(
      `SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.equal(pending.rowCount, 0);
    const outbox = await db.query<{ payload: Record<string, unknown>; delivery_id: string }>(
      `SELECT payload, delivery_id FROM ork_agent_webhook_outbox WHERE delivery_id LIKE $1`,
      [`${aid}:%`],
    );
    const decided = outbox.rows.find((r) => String(r.delivery_id).endsWith(":decided"));
    assert.ok(decided);
    const by = decided!.payload.decided_by as { name?: string; role?: string };
    assert.ok(by.name && !/система/i.test(by.name));
    assert.notEqual(by.role, "system");
    const auto = outbox.rows.find((r) => String(r.delivery_id).includes("route_auto_ok"));
    assert.equal(auto, undefined);
  });

  it("same without active directors on escalation path", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const aid = await createPendingApproval("Без директоров");
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director1! })
      .send({ decision: "ok" })
      .expect(200);
    await db.query(`UPDATE users SET status='disabled' WHERE role='director'`);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({ slot2: { approver_kind: "none" } }).expect(200);
    const st = await db.query(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "decided");
    assert.equal(st.rows[0]!.decision, "ok");
    await db.query(`UPDATE users SET status='active' WHERE role='director'`);
  });

  it("two on slot1: colleague stays closed after second slot route change", async () => {
    const tid = taskId + 3;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    assert.equal(put.status, 201);
    const localClaimId = put.body.claim_id as string;
    const aid = await createPendingApproval("Два на первом", tid);
    const open0 = await db.query<{ user_id: string }>(
      `SELECT user_id::text FROM ork_approval_approvers WHERE approval_id=$1 AND NOT closed_without_decision AND decision IS NULL`,
      [aid],
    );
    assert.ok(open0.rowCount! >= 2);
    const slot2 = await db.query(
      `SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=2 AND NOT closed_without_decision`,
      [aid],
    );
    assert.ok(slot2.rowCount, "second slot approver must exist before first decision");
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director1! })
      .send({ decision: "ok" })
      .expect(200);
    const closed = await db.query<{ closed_note: string | null }>(
      `SELECT closed_note FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
      [aid, users.director2!.id],
    );
    assert.match(closed.rows[0]?.closed_note ?? "", /Ответил/i);
    await lk("put", `/claims/${localClaimId}/approval-route/P4`, "head")
      .send({ slot2: { approver_kind: "user", approver_user_id: users.head!.id } })
      .expect(200);
    const stillClosed = await db.query(
      `SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND closed_without_decision AND decision IS NULL`,
      [aid, users.director2!.id],
    );
    assert.equal(stillClosed.rowCount, 1);
    const peerDec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director2! })
      .send({ decision: "no" });
    assert.equal(peerDec.status, 409);
    const fin = await db.query(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(fin.rows[0]!.status, "pending");
    assert.equal(fin.rows[0]!.decision, null);
  });

  it("change slot1 after first answered keeps decision and waits only for second", async () => {
    const tid = taskId + 4;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    assert.equal(put.status, 201);
    const localClaimId = put.body.claim_id as string;
    const aid = await createPendingApproval("Смена первого", tid);
    const slot2 = await db.query(
      `SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=2 AND NOT closed_without_decision`,
      [aid],
    );
    assert.ok(slot2.rowCount, "second slot approver must exist");
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director1! })
      .send({ decision: "ok", comment: "сохранить" })
      .expect(200);
    await lk("put", `/claims/${localClaimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.head!.id } })
      .expect(200);
    const d1 = await db.query(`SELECT decision, comment FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`, [
      aid,
      users.director1!.id,
    ]);
    assert.equal(d1.rows[0]!.decision, "ok");
    assert.equal(d1.rows[0]!.comment, "сохранить");
    const st = await db.query(`SELECT status FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "pending");
    const open = await db.query(
      `SELECT approver_slot FROM ork_approval_approvers WHERE approval_id=$1 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.ok(open.rows.every((r) => r.approver_slot === 2));
  });

  it("rejects route change when nobody can approve (422, unchanged)", async () => {
    const tid = taskId + 5;
    const body = { ...claimBody(tid), client_is_key: false, amount_estimate: 1000 };
    const put = await agent("put", `/claims/${tid}`).send(body);
    assert.equal(put.status, 201);
    const localClaimId = put.body.claim_id as string;
    await db.query(
      `UPDATE ork_approval_second_flags SET on_threshold=FALSE, on_top_or_key=FALSE, on_repeat=FALSE WHERE action_code='P4'`,
    );
    await db.query(`UPDATE users SET status='active' WHERE role='director'`);
    const aid = await createPendingApproval("Некому", tid);
    await db.query(`UPDATE users SET status='disabled' WHERE role='director'`);
    try {
    const before = await db.query(`SELECT COUNT(*)::int AS n FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [localClaimId]);
    const apprBefore = await db.query(
      `SELECT user_id::text, approver_slot, decision, closed_without_decision, closed_note FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY user_id`,
      [aid],
    );
    const eventsBefore = await db.query(`SELECT COUNT(*)::int AS n FROM ork_claim_events WHERE claim_id=$1::uuid`, [localClaimId]);
    const outboxBefore = await db.query(`SELECT COUNT(*)::int AS n FROM ork_agent_webhook_outbox WHERE delivery_id LIKE $1`, [`${aid}:%`]);
    const auditBefore = await db.query(`SELECT COUNT(*)::int AS n FROM ork_audit_log WHERE target=$1`, [aid]);
    const res = await lk("put", `/claims/${localClaimId}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "role", approver_role: "director" },
    });
    assert.equal(res.status, 422);
    assert.match(String(res.body.message ?? res.body.error?.message ?? ""), /Некому согласовать/i);
    const after = await db.query(`SELECT COUNT(*)::int AS n FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [localClaimId]);
    assert.equal(before.rows[0]!.n, after.rows[0]!.n);
    const apprAfter = await db.query(
      `SELECT user_id::text, approver_slot, decision, closed_without_decision, closed_note FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY user_id`,
      [aid],
    );
    assert.deepEqual(apprAfter.rows, apprBefore.rows);
    const eventsAfter = await db.query(`SELECT COUNT(*)::int AS n FROM ork_claim_events WHERE claim_id=$1::uuid`, [localClaimId]);
    assert.equal(eventsAfter.rows[0]!.n, eventsBefore.rows[0]!.n);
    const outboxAfter = await db.query(`SELECT COUNT(*)::int AS n FROM ork_agent_webhook_outbox WHERE delivery_id LIKE $1`, [`${aid}:%`]);
    assert.equal(outboxAfter.rows[0]!.n, outboxBefore.rows[0]!.n);
    const auditAfter = await db.query(`SELECT COUNT(*)::int AS n FROM ork_audit_log WHERE target=$1`, [aid]);
    assert.equal(auditAfter.rows[0]!.n, auditBefore.rows[0]!.n);
    const st = await db.query(`SELECT status FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "pending");
    } finally {
      await db.query(`UPDATE users SET status='active' WHERE role='director'`);
      await db.query(
        `UPDATE ork_approval_second_flags SET on_threshold=TRUE, on_top_or_key=TRUE, on_repeat=TRUE WHERE action_code='P4'`,
      );
    }
  });

  it("removed by route and brought back can decide again", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const aid = await createPendingApproval("Вернуть в путь");
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.admin!.id } })
      .expect(200);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.head!.id } })
      .expect(200);
    let dec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.admin! })
      .send({ decision: "ok" });
    assert.equal(dec.status, 409);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.admin!.id } })
      .expect(200);
    dec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.admin! })
      .send({ decision: "ok" });
    assert.equal(dec.status, 200);
  });

  it("concurrent decision and route change does not 503", async () => {
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await db.query(`UPDATE users SET status='active' WHERE role='director'`);
    const aid = await createPendingApproval("Гонка");
    const results = await Promise.allSettled([
      request(app)
        .post(`/api/ork/approvals/${aid}/decision`)
        .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director1! })
        .send({ decision: "ok" }),
      lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
        slot2: { approver_kind: "user", approver_user_id: users.head!.id },
      }),
    ]);
    for (const r of results) {
      if (r.status === "rejected") continue;
      assert.notEqual(r.value.status, 503);
      assert.ok([200, 409, 422].includes(r.value.status), `unexpected ${r.value.status}`);
    }
  });
});