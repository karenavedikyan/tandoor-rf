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
const taskId = 1100550;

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

async function approvalSnapshot(aid: string) {
  const st = await db.query<{ status: string; decision: string | null }>(
    `SELECT status, decision FROM ork_approvals WHERE id=$1`,
    [aid],
  );
  const rows = await db.query<{
    user_id: string;
    approver_slot: number;
    decision: string | null;
    reason: string | null;
    closed_without_decision: boolean;
    closed_note: string | null;
  }>(
    `SELECT user_id::text, approver_slot, decision, reason, closed_without_decision, closed_note
       FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY approver_slot, user_id`,
    [aid],
  );
  return { status: st.rows[0]!.status, decision: st.rows[0]!.decision, approvers: rows.rows };
}

describe("ORK approval route sync M9", { concurrency: false }, () => {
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
      ["rop", "manager", "ork_head", "РОП Тестовый"],
    ] as const) {
      const email = `ork-m9-${key}@test.local`;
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
          [u.id, ork, 88520 + Object.keys(users).length],
        );
      }
    }
    let b24 = 885300;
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

  it("F1: second director ok stays on slot2 when first gets closed director1", async () => {
    const tid = taskId;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("F1 два директора", tid);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({
        slot1: { approver_kind: "user", approver_user_id: users.head!.id },
        slot2: { approver_kind: "role", approver_role: "director" },
      })
      .expect(200);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director2! })
      .send({ decision: "ok", comment: "д2 да" })
      .expect(200);
    const d1Closed = await db.query<{ closed_note: string | null }>(
      `SELECT closed_note FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
      [aid, users.director1!.id],
    );
    assert.match(d1Closed.rows[0]!.closed_note ?? "", /Ответил/i);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.director1!.id } })
      .expect(200);
    const d2 = await db.query<{ approver_slot: number; decision: string; reason: string | null }>(
      `SELECT approver_slot, decision, reason FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
      [aid, users.director2!.id],
    );
    assert.equal(d2.rows[0]!.decision, "ok");
    assert.equal(d2.rows[0]!.approver_slot, 2);
    assert.notEqual(d2.rows[0]!.reason, "escalation");
    const d1Open = await db.query(
      `SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision AND approver_slot=1`,
      [aid, users.director1!.id],
    );
    assert.equal(d1Open.rowCount, 1);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director1! })
      .send({ decision: "no", comment: "д1 нет" })
      .expect(200);
    const snap = await approvalSnapshot(aid);
    assert.equal(snap.status, "decided");
    assert.equal(snap.decision, "no");
  });

  it("G1: one combined PUT matches two PUTs — no move onto answered slot2", async () => {
    const runScenario = async (combined: boolean) => {
      const tid = taskId + 1 + (combined ? 0 : 1000);
      const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
      const claimId = put.body.claim_id as string;
      const aid = await createPendingApproval(`G1 ${combined ? "one" : "two"} ${tid}`, tid);
      await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
        .send({ slot1: { approver_kind: "user", approver_user_id: users.head!.id } })
        .expect(200);
      await request(app)
        .post(`/api/ork/approvals/${aid}/decision`)
        .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.rop! })
        .send({ decision: "ok", comment: "роп да" })
        .expect(200);
      if (combined) {
        await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
          .send({
            slot1: { approver_kind: "user", approver_user_id: users.lazukin!.id },
            slot2: { approver_kind: "user", approver_user_id: users.head!.id },
          })
          .expect(200);
      } else {
        await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
          .send({ slot1: { approver_kind: "user", approver_user_id: users.lazukin!.id } })
          .expect(200);
        await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
          .send({ slot2: { approver_kind: "user", approver_user_id: users.head!.id } })
          .expect(200);
      }
      const rop = await db.query<{ decision: string; approver_slot: number }>(
        `SELECT decision, approver_slot FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
        [aid, users.rop!.id],
      );
      assert.equal(rop.rows[0]!.decision, "ok");
      assert.equal(rop.rows[0]!.approver_slot, 2);
      const laz = await db.query(
        `SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision AND approver_slot=1`,
        [aid, users.lazukin!.id],
      );
      assert.equal(laz.rowCount, 1);
      const headOn2 = await db.query<{ decision: string | null }>(
        `SELECT decision FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND approver_slot=2`,
        [aid, users.head!.id],
      );
      assert.equal(headOn2.rowCount, 0);
      const headOpen = await db.query(
        `SELECT closed_without_decision FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
        [aid, users.head!.id],
      );
      assert.ok(headOpen.rowCount === 0 || headOpen.rows[0]!.closed_without_decision === true);
      return { aid, claimId };
    };
    const one = await runScenario(true);
    const two = await runScenario(false);
    const s1 = await approvalSnapshot(one.aid);
    const s2 = await approvalSnapshot(two.aid);
    assert.equal(s1.status, s2.status);
    assert.equal(s1.decision, s2.decision);
  });

  it("P4: promote ROP message after first answered (N2)", async () => {
    const tid = taskId + 2;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("P4 promote text", tid);
    await request(app)
      .post(`/api/ork/approvals/${aid}/decision`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.director1! })
      .send({ decision: "ok" })
      .expect(200);
    const route = await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.rop!.id } });
    assert.equal(route.status, 200);
    assert.match(String(route.body.message), /перенесён со второго места на первое/i);
    assert.doesNotMatch(String(route.body.message), /Действует только в этой рекламации/i);
    assert.equal(Boolean(route.body.reassigned), true);
    const rop = await db.query<{ approver_slot: number }>(
      `SELECT approver_slot FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision`,
      [aid, users.rop!.id],
    );
    assert.equal(rop.rows[0]!.approver_slot, 1);
  });

  it("P4: second overlap dropped message when second equals first candidates", async () => {
    const tid = taskId + 3;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("P4 overlap", tid);
    const route = await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({
        slot1: { approver_kind: "user", approver_user_id: users.head!.id },
        slot2: { approver_kind: "user", approver_user_id: users.head!.id },
      });
    assert.equal(route.status, 200);
    assert.match(String(route.body.message), /совпадает с первым и не запрашивается отдельно/i);
    const headRows = await db.query<{ approver_slot: number; closed_without_decision: boolean }>(
      `SELECT approver_slot, closed_without_decision FROM ork_approval_approvers
        WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL`,
      [aid, users.head!.id],
    );
    assert.equal(headRows.rowCount, 1);
    assert.equal(headRows.rows[0]!.approver_slot, 1);
    assert.equal(headRows.rows[0]!.closed_without_decision, false);
  });

  it("H2: two directors stay open on slot2 when only slot1 edited", async () => {
    const tid = taskId + 4;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("H2 d2 slot2", tid);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({
        slot1: { approver_kind: "user", approver_user_id: users.head!.id },
        slot2: { approver_kind: "role", approver_role: "director" },
      })
      .expect(200);
    const before = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND approver_slot=2 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.ok(Number(before.rows[0]!.n) >= 2);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.lazukin!.id } })
      .expect(200);
    const after = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND approver_slot=2 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.equal(before.rows[0]!.n, after.rows[0]!.n);
  });
});