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
const taskId = 1100560;

function agent(method: "put" | "post", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "put" | "delete" | "post", path: string, who: string, query?: string) {
  const p = `/api/ork${path}${query ? `?${query}` : ""}`;
  return request(app)[method](p).set({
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

type ApprRow = {
  user_id: string;
  approver_slot: number;
  decision: string | null;
  closed_without_decision: boolean;
};

async function loadApproverRows(aid: string): Promise<ApprRow[]> {
  const rows = await db.query<ApprRow>(
    `SELECT user_id::text, approver_slot, decision, closed_without_decision
       FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY user_id, approver_slot`,
    [aid],
  );
  return rows.rows;
}

function approverFingerprint(rows: ApprRow[]): string {
  return rows
    .map((r) => `${r.user_id}:${r.approver_slot}:${r.decision ?? ""}:${r.closed_without_decision}`)
    .sort()
    .join("|");
}

async function expectPostResetState(aid: string): Promise<void> {
  const rows = await loadApproverRows(aid);
  const laz = rows.find((r) => r.user_id === users.lazukin!.id);
  assert.equal(laz?.decision, "ok");
  assert.equal(laz?.approver_slot, 1);
  const headOpen = rows.find((r) => r.user_id === users.head!.id && !r.closed_without_decision && r.decision === null);
  assert.equal(headOpen, undefined);
  const ropOpen = rows.find(
    (r) => r.user_id === users.rop!.id && r.approver_slot === 2 && r.decision === null && !r.closed_without_decision,
  );
  assert.ok(ropOpen);
  const st = await db.query<{ status: string }>(`SELECT status FROM ork_approvals WHERE id=$1`, [aid]);
  assert.equal(st.rows[0]!.status, "pending");
  const headNo = await request(app)
    .post(`/api/ork/approvals/${aid}/decision`)
    .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.head! })
    .send({ decision: "no" });
  assert.equal(headNo.status, 409);
}

async function setupLazukinHeadAnswered(tid: number): Promise<{ claimId: string; aid: string }> {
  const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
  assert.equal(put.status, 201);
  const claimId = put.body.claim_id as string;
  const aid = await createPendingApproval(`R2 ${tid}`, tid);
  await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
    .send({
      slot1: { approver_kind: "user", approver_user_id: users.lazukin!.id },
      slot2: { approver_kind: "user", approver_user_id: users.head!.id },
    })
    .expect(200);
  await request(app)
    .post(`/api/ork/approvals/${aid}/decision`)
    .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies.lazukin! })
    .send({ decision: "ok", comment: "лазукин" })
    .expect(200);
  return { claimId, aid };
}

describe("ORK approval route sync M10", { concurrency: false }, () => {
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
      const email = `ork-m10-${key}@test.local`;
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
          [u.id, ork, 88620 + Object.keys(users).length],
        );
      }
    }
    let b24 = 886300;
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
    await db.end();
    await resetPoolForTests();
  });

  it("R1: overlap text when slot2 user is in slot1 role (key client)", async () => {
    const tid = taskId;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    await createPendingApproval("R1 role+user", tid);
    const route = await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "role", approver_role: "director" },
      slot2: { approver_kind: "user", approver_user_id: users.director1!.id },
    });
    assert.equal(route.status, 200);
    assert.match(String(route.body.message), /совпадает с первым и не запрашивается отдельно/i);
  });

  it("R1: overlap text when same user on both slots (explicit)", async () => {
    const tid = taskId + 1;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    await createPendingApproval("R1 explicit dup", tid);
    const route = await lk("put", `/claims/${claimId}/approval-route/P4`, "head").send({
      slot1: { approver_kind: "user", approver_user_id: users.head!.id },
      slot2: { approver_kind: "user", approver_user_id: users.head!.id },
    });
    assert.equal(route.status, 200);
    assert.match(String(route.body.message), /совпадает с первым и не запрашивается отдельно/i);
  });

  it("R2: four reset orders give the same approver rows", async () => {
    const runs: string[] = [];
    const orders = [
      async (claimId: string) => {
        await lk("delete", `/claims/${claimId}/approval-route/P4`, "head", "slot=2").expect(200);
        await lk("delete", `/claims/${claimId}/approval-route/P4`, "head", "slot=1").expect(200);
      },
      async (claimId: string) => {
        await lk("delete", `/claims/${claimId}/approval-route/P4`, "head", "slot=1").expect(200);
        await lk("delete", `/claims/${claimId}/approval-route/P4`, "head", "slot=2").expect(200);
      },
      async (claimId: string) => {
        await lk("delete", `/claims/${claimId}/approval-route/P4`, "head").expect(200);
      },
      async (claimId: string) => {
        await lk("delete", `/claims/${claimId}/approval-route`, "head").expect(200);
      },
    ];
    for (let i = 0; i < orders.length; i += 1) {
      const tid = taskId + 10 + i;
      const { claimId, aid } = await setupLazukinHeadAnswered(tid);
      await orders[i]!(claimId);
      await expectPostResetState(aid);
      runs.push(approverFingerprint(await loadApproverRows(aid)));
    }
    for (let i = 1; i < runs.length; i += 1) {
      assert.equal(runs[0], runs[i]);
    }
  });

  it("PUT same specialist role does not close slot1 peers", async () => {
    const tid = taskId + 20;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid, false));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("same role noop", tid);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "role", approver_role: "ork_specialist" } })
      .expect(200);
    const openBefore = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND approver_slot=1 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.ok(Number(openBefore.rows[0]!.n) >= 1);
    const res = await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "role", approver_role: "ork_specialist" } });
    assert.equal(res.status, 200);
    assert.match(String(res.body.message), /Правок на этом шаге не было/i);
    const openAfter = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND approver_slot=1 AND decision IS NULL AND NOT closed_without_decision`,
      [aid],
    );
    assert.equal(openBefore.rows[0]!.n, openAfter.rows[0]!.n);
  });

  it("reset step restores director candidates on slot1", async () => {
    const tid = taskId + 21;
    const put = await agent("put", `/claims/${tid}`).send(claimBody(tid));
    const claimId = put.body.claim_id as string;
    const aid = await createPendingApproval("reset candidates", tid);
    await lk("put", `/claims/${claimId}/approval-route/P4`, "head")
      .send({ slot1: { approver_kind: "user", approver_user_id: users.head!.id } })
      .expect(200);
    await lk("delete", `/claims/${claimId}/approval-route/P4`, "head").expect(200);
    const dirs = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers aa JOIN users u ON u.id = aa.user_id
        WHERE aa.approval_id=$1 AND u.role='director' AND aa.approver_slot=1 AND aa.decision IS NULL AND NOT aa.closed_without_decision`,
      [aid],
    );
    assert.ok(Number(dirs.rows[0]!.n) >= 2);
  });
});