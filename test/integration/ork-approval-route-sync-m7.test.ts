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
const taskId = 1100530;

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

describe("ORK approval route sync M7 (slot moves)", { concurrency: false }, () => {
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
    ] as const) {
      const email = `ork-m7-${key}@test.local`;
      const u = await createTestUser({
        databaseUrl: url,
        email,
        password: PASSWORD,
        fullName:
          key === "director1" ? "Гончаренко Директор"
            : key === "rop" ? "РОП Тестовый"
              : `M7 ${key}`,
        role: role as "admin",
      });
      users[key] = { id: u.id, email };
      if (key === "rop") await db.query(`UPDATE users SET role='rop' WHERE id=$1::uuid`, [u.id]);
      if (ork) {
        await db.query(
          `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, $2, $3, TRUE)
           ON CONFLICT (user_id) DO UPDATE SET ork_role=$2, active=TRUE`,
          [u.id, ork, 88320 + Object.keys(users).length],
        );
      }
    }
    let b24 = 883300;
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
    await db.query(`UPDATE users SET status='active' WHERE role='director'`);
    await db.end();
    await resetPoolForTests();
  });

  it("M1: promote second to first — ROP stays open on slot 1 (directors off)", async () => {
    await db.query(`UPDATE users SET status='disabled' WHERE role='director'`);
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    const aid = await createPendingApproval("M1 без директоров");
    const route = await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "user", approver_user_id: users.rop!.id },
    });
    assert.equal(route.status, 200);
    assert.match(String(route.body.message), /РОП/i);
    const st = await db.query<{ status: string }>(`SELECT status FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "pending");
    const rop = await db.query<{ approver_slot: number }>(
      `SELECT approver_slot FROM ork_approval_approvers
        WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision`,
      [aid, users.rop!.id],
    );
    assert.equal(rop.rowCount, 1);
    assert.equal(rop.rows[0]!.approver_slot, 1);
    await db.query(`UPDATE users SET status='active' WHERE role='director'`);
  });

  it("M1: promote second to first — no director escalation when directors on", async () => {
    const tid = taskId + 1;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    assert.equal(put.status, 201);
    const localClaim = put.body.claim_id as string;
    const aid = await createPendingApproval("M1 с директорами", tid);
    const route = await lk("put", `/claims/${localClaim}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "user", approver_user_id: users.rop!.id },
    });
    assert.equal(route.status, 200);
    assert.match(String(route.body.message), /РОП/i);
    const dirOpen = await db.query(
      `SELECT 1 FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id
        WHERE aa.approval_id=$1 AND u.role='director' AND aa.decision IS NULL AND NOT aa.closed_without_decision`,
      [aid],
    );
    assert.equal(dirOpen.rowCount, 0);
    const rop = await db.query(
      `SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision AND approver_slot=1`,
      [aid, users.rop!.id],
    );
    assert.equal(rop.rowCount, 1);
  });

  it("M2: first ok then promote pending second — ROP decides final", async () => {
    const tid = taskId + 2;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    assert.equal(put.status, 201);
    const localClaim = put.body.claim_id as string;
    const aid = await createPendingApproval("M2 перенос", tid);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director1! })
      .send({ decision: "ok", comment: "первый" })
      .expect(200);
    await lk("put", `/claims/${localClaim}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.rop!.id } })
      .expect(200);
    const ropOpen = await db.query(
      `SELECT approver_slot FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision`,
      [aid, users.rop!.id],
    );
    assert.equal(ropOpen.rowCount, 1);
    assert.equal(ropOpen.rows[0]!.approver_slot, 1);
    const st0 = await db.query(`SELECT status FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st0.rows[0]!.status, "pending");
    const dec = await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.rop! })
      .send({ decision: "no", comment: "роп нет" });
    assert.equal(dec.status, 200);
    const st = await db.query<{ status: string; decision: string }>(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "decided");
    assert.equal(st.rows[0]!.decision, "no");
    const outbox = await db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ork_agent_webhook_outbox WHERE delivery_id=$1`,
      [`${aid}:decided`],
    );
    assert.equal(outbox.rowCount, 1);
    const by = outbox.rows[0]!.payload.decided_by as { name?: string };
    assert.match(by.name ?? "", /РОП/i);
  });

  it("M2: parallel route vs decision — 12 runs same outcome", async () => {
    const runOnce = async () => {
      const tid = taskId + 100 + Math.floor(Math.random() * 10000);
      const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
      assert.equal(put.status, 201);
      const localClaim = put.body.claim_id as string;
      const aid = await createPendingApproval(`M2 race ${tid}`, tid);
      await request(app)
        .post(`/api/ork/approvals/${aid}/decision`)
        .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director1! })
        .send({ decision: "ok" })
        .expect(200);
      await Promise.allSettled([
        request(app)
          .post(`/api/ork/approvals/${aid}/decision`)
          .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.rop! })
          .send({ decision: "ok", comment: "роп" }),
        lk("put", `/claims/${localClaim}/approval-route/P4`, "head").send({
          slot1: { approver_kind: "user", approver_user_id: users.rop!.id },
        }),
      ]);
      const st = await db.query<{ status: string; decision: string | null }>(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [aid]);
      const ropRow = await db.query<{
        decision: string | null;
        closed_without_decision: boolean;
        approver_slot: number;
      }>(
        `SELECT decision, closed_without_decision, approver_slot FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
        [aid, users.rop!.id],
      );
      assert.ok(st.rows[0]!.status === "decided" || st.rows[0]!.status === "pending");
      assert.equal(ropRow.rows[0]?.decision, "ok");
      assert.equal(ropRow.rows[0]?.closed_without_decision, false);
      if (st.rows[0]!.status === "decided") {
        assert.equal(st.rows[0]!.decision, "ok");
        assert.ok([1, 2].includes(ropRow.rows[0]!.approver_slot));
      } else {
        assert.equal(ropRow.rows[0]!.approver_slot, 1);
      }
    };
    await Promise.all(Array.from({ length: 12 }, () => runOnce()));
  });

  it("M3: second answered ok then slot1 none — finalized by second (directors off)", async () => {
    await db.query(`UPDATE users SET status='disabled' WHERE role='director'`);
    const tid = taskId + 3;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    assert.equal(put.status, 201);
    const localClaim = put.body.claim_id as string;
    const aid = await createPendingApproval("M3 без директоров", tid);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.rop! })
      .send({ decision: "ok", comment: "второй раньше" })
      .expect(200);
    const route = await lk("put", `/claims/${localClaim}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "none" },
    });
    assert.equal(route.status, 200);
    const st = await db.query<{ status: string; decision: string }>(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "decided");
    assert.equal(st.rows[0]!.decision, "ok");
    const dirOpen = await db.query(
      `SELECT 1 FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id
        WHERE aa.approval_id=$1 AND u.role='director' AND aa.decision IS NULL AND NOT aa.closed_without_decision`,
      [aid],
    );
    assert.equal(dirOpen.rowCount, 0);
    const auto = await db.query(`SELECT 1 FROM ork_agent_webhook_outbox WHERE delivery_id LIKE $1`, [`${aid}:route_auto_ok`]);
    assert.equal(auto.rowCount, 0);
    const outbox = await db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ork_agent_webhook_outbox WHERE delivery_id=$1`,
      [`${aid}:decided`],
    );
    const by = outbox.rows[0]!.payload.decided_by as { name?: string; role?: string };
    assert.match(by.name ?? "", /РОП/i);
    assert.notEqual(by.role, "system");
    await db.query(`UPDATE users SET status='active' WHERE role='director'`);
  });

  it("M3: second answered ok then slot1 none — with directors", async () => {
    const tid = taskId + 4;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    assert.equal(put.status, 201);
    const localClaim = put.body.claim_id as string;
    const aid = await createPendingApproval("M3 с директорами", tid);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.rop! })
      .send({ decision: "ok" })
      .expect(200);
    await lk("put", `/claims/${localClaim}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "none" },
    }).expect(200);
    const st = await db.query(`SELECT status, decision FROM ork_approvals WHERE id=$1`, [aid]);
    assert.equal(st.rows[0]!.status, "decided");
    assert.equal(st.rows[0]!.decision, "ok");
    const dirs = await db.query(
      `SELECT 1 FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id
        WHERE aa.approval_id=$1 AND u.role='director' AND NOT aa.closed_without_decision AND aa.decision IS NULL`,
      [aid],
    );
    assert.equal(dirs.rowCount, 0);
  });
});