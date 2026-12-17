import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import {
  ORK_CLAIM_SOFT_DELETE_RETENTION_DAYS,
  runOrkClaimAutoPurgeOnce,
  setOrkClaimPurgeClockForTests,
} from "../../src/ork/claim-lifecycle";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const users: Record<string, { id: string; email: string }> = {};
const cookies: Record<string, string> = {};

function agent(method: "put" | "post" | "get", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "post" | "put" | "patch", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    client: { name: `Клиент ${taskId}` },
    manager: { name: "Менеджер", b24_id: 991101 },
    fields: { product: "Дверь" },
    category: "VH",
    stage: "P4",
    test_mode: true,
    ...over,
  };
}

function approvalBody(taskId: number) {
  return {
    claim_b24_task_id: taskId,
    stage: "P4",
    approver_roles: ["ork_head"],
    approver_b24_ids: [991110],
    question: "Согласовать ответ?",
    options: ["ok", "no", "edit"],
    amount: 0,
    draft_kind: "client_reply",
    draft_text: "Текст ответа",
    due_at: new Date(Date.now() + 86400000).toISOString(),
    priority: "normal",
  };
}

async function seedClaim(taskId: number, over: Record<string, unknown> = {}) {
  const put = await agent("put", `/claims/${taskId}`).send(claimBody(taskId, over));
  assert.ok(put.status === 200 || put.status === 201);
  return put.body.claim_id as string;
}

describe("ORK claim archive and delete", { concurrency: false }, () => {
  let claimA = "";
  let claimB = "";
  let taskA = 1101001;
  let taskB = 1101002;

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });
    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));

    for (const [key, role] of [
      ["admin", "admin"],
      ["ork", "manager"],
      ["expert", "manager"],
      ["rop", "rop"],
    ] as const) {
      const email = `ork-arch-${key}@test.local`;
      const u = await createTestUser({ databaseUrl: url, email, password: PASSWORD, fullName: `ORK ${key}`, role });
      users[key] = { id: u.id, email };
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
    await lk("put", `/admin/profiles/${users.ork!.id}`, "admin").send({ ork_role: "ork_head", b24_user_id: 991110 }).expect(200);
    await lk("put", `/admin/profiles/${users.admin!.id}`, "admin").send({ ork_role: "ork_admin", b24_user_id: 991111 }).expect(200);
    await lk("put", `/admin/profiles/${users.expert!.id}`, "admin").send({
      ork_role: "project_expert",
      expert_categories: ["VH"],
      b24_user_id: 991112,
    }).expect(200);
    await lk("put", `/admin/profiles/${users.rop!.id}`, "admin").send({ ork_role: "sales_head", b24_user_id: 991114 }).expect(200);

    const putA = await agent("put", `/claims/${taskA}`).send(claimBody(taskA));
    claimA = putA.body.claim_id as string;
    const putB = await agent("put", `/claims/${taskB}`).send(claimBody(taskB));
    claimB = putB.body.claim_id as string;
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    setOrkClaimPurgeClockForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  it("archives and unarchives with agent event and list exclusion", async () => {
    const arch = await lk("post", "/claims/archive", "ork").send({ ids: [claimA], reason: "тест" });
    assert.equal(arch.status, 200);
    assert.match(arch.body.message, /архив/i);
    const list = await lk("get", "/claims", "ork");
    const row = (list.body.items as Array<{ id: string; list_bucket: string }>).find((x) => x.id === claimA);
    assert.equal(row?.list_bucket, "archive");
    const openItems = (list.body.items as Array<{ id: string; list_bucket: string }>).filter((x) => x.list_bucket !== "archive");
    assert.ok(!openItems.some((x) => x.id === claimA));
    const out = await db.query(
      `SELECT event_type FROM ork_agent_webhook_outbox WHERE event_type='claim.archived' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(out.rowCount, 1);
    const write = await agent("put", `/claims/${taskA}`).send(claimBody(taskA));
    assert.equal(write.status, 409);
    assert.equal(write.body.error.code, "claim_archived");
    const un = await lk("post", "/claims/unarchive", "ork").send({ ids: [claimA] });
    assert.equal(un.status, 200);
    const ev = await db.query(`SELECT kind FROM ork_claim_events WHERE claim_id=$1::uuid AND kind='claim_unarchived'`, [claimA]);
    assert.equal(ev.rowCount, 1);
  });

  it("soft delete hides from staff and allows admin restore", async () => {
    const del = await lk("post", "/claims/delete", "ork").send({ ids: [claimB], reason: "убрать" });
    assert.equal(del.status, 200);
    const hidden = await lk("get", `/claims/${claimB}`, "ork");
    assert.equal(hidden.status, 404);
    assert.equal(hidden.body.error.code, "claim_deleted");
    const adminGet = await lk("get", `/claims/${claimB}`, "admin");
    assert.equal(adminGet.status, 200);
    assert.equal(adminGet.body.lifecycle_mode, "deleted");
    const restore = await lk("post", "/claims/restore", "admin").send({ ids: [claimB] });
    assert.equal(restore.status, 200);
    const back = await lk("get", `/claims/${claimB}`, "ork");
    assert.equal(back.status, 200);
    assert.equal(back.body.lifecycle_mode, "active");
    const archCol = await db.query<{ archived_at: Date | null }>("SELECT archived_at FROM ork_claims WHERE id=$1::uuid", [claimB]);
    assert.equal(archCol.rows[0]!.archived_at, null);
  });

  it("expert cannot archive", async () => {
    const arch = await lk("post", "/claims/archive", "expert").send({ ids: [claimA] });
    assert.equal(arch.status, 403);
  });

  it("blocks human mutations on archived and deleted claims", async () => {
    await lk("post", "/claims/unarchive", "ork").send({ ids: [claimA] });
    await lk("post", "/claims/archive", "ork").send({ ids: [claimA], reason: "hold" });
    const patch = await lk("patch", `/claims/${claimA}`, "ork").send({ stage: "P5" });
    assert.equal(patch.status, 409);
    assert.equal(patch.body.error.code, "claim_archived");
    const assign = await lk("patch", `/claims/${claimA}/assign`, "ork").send({ user_id: users.ork!.id });
    assert.equal(assign.status, 409);
    const comment = await lk("post", `/claims/${claimA}/comments`, "ork").send({ text: "x" });
    assert.equal(comment.status, 409);
    await lk("post", "/claims/delete", "ork").send({ ids: [claimB], reason: "gone" });
    const humanPatch = await lk("patch", `/claims/${claimB}`, "ork").send({ stage: "P5" });
    assert.equal(humanPatch.status, 404);
    assert.equal(humanPatch.body.error.code, "claim_deleted");
    await lk("post", "/claims/restore", "admin").send({ ids: [claimB] });
    await lk("post", "/claims/unarchive", "ork").send({ ids: [claimA] });
  });

  it("rejects invalid claim uuid in bulk body", async () => {
    const r = await lk("post", "/claims/archive", "ork").send({
      ids: ["00000000-0000-0000-0000-000000000000"],
    });
    assert.equal(r.status, 422);
  });

  it("mixed return from arch tab restores archived and deleted", async () => {
    await lk("post", "/claims/archive", "ork").send({ ids: [claimA] });
    await lk("post", "/claims/delete", "ork").send({ ids: [claimB] });
    const back = await lk("post", "/claims/unarchive", "admin").send({ ids: [claimA, claimB] });
    assert.equal(back.status, 200);
    assert.match(back.body.message, /возвращен|восстановлен/i);
    const a = await lk("get", `/claims/${claimA}`, "ork");
    const b = await lk("get", `/claims/${claimB}`, "ork");
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
  });

  it("purge after retention removes claim and writes journal", async () => {
    const t = 1101003;
    const put = await agent("put", `/claims/${t}`).send(claimBody(t));
    const id = put.body.claim_id as string;
    await lk("post", "/claims/delete", "ork").send({ ids: [id] });
    const deletedAt = new Date("2020-01-01T12:00:00Z");
    await db.query(`UPDATE ork_claims SET deleted_at=$2 WHERE id=$1::uuid`, [id, deletedAt]);
    const now = new Date(deletedAt.getTime() + (ORK_CLAIM_SOFT_DELETE_RETENTION_DAYS + 1) * 86400000);
    setOrkClaimPurgeClockForTests(() => now);
    const stats = await runOrkClaimAutoPurgeOnce(db);
    assert.ok(stats.purged >= 1);
    const gone = await db.query(`SELECT 1 FROM ork_claims WHERE id=$1::uuid`, [id]);
    assert.equal(gone.rowCount, 0);
    const journal = await db.query(`SELECT claim_no, purged_by_label FROM ork_claim_purge_journal WHERE claim_no=$1`, [
      String(t).slice(-4),
    ]);
    assert.equal(journal.rowCount, 1);
    assert.equal(journal.rows[0]!.purged_by_label, "автоматически");
  });

  it("blocks approval decision, cancel and notify on archived and deleted claims", async () => {
    const taskC = 1101010;
    const idC = await seedClaim(taskC);
    const ap = await agent("post", "/approvals").send(approvalBody(taskC));
    assert.equal(ap.status, 201);
    const aprId = ap.body.approval_id as string;
    await lk("post", "/claims/archive", "ork").send({ ids: [idC], reason: "hold" });
    const decArch = await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    assert.equal(decArch.status, 409);
    assert.equal(decArch.body.error.code, "claim_archived");
    const cancelArch = await agent("post", `/approvals/${aprId}/cancel`);
    assert.equal(cancelArch.status, 409);
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idC] });
    await lk("post", "/claims/delete", "ork").send({ ids: [idC], reason: "gone" });
    const decDel = await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    assert.equal(decDel.status, 409);
    assert.equal(decDel.body.error.code, "claim_deleted");
    const notify = await agent("post", "/notify").send({ b24_user_id: 991110, text: "ping", claim_b24_task_id: taskC });
    assert.equal(notify.status, 409);
    await lk("post", "/claims/restore", "admin").send({ ids: [idC] });
  });

  it("allows approval decision after unarchive and after restore from delete", async () => {
    const taskD = 1101011;
    const idD = await seedClaim(taskD);
    const ap = await agent("post", "/approvals").send(approvalBody(taskD));
    const aprId = ap.body.approval_id as string;
    await lk("post", "/claims/archive", "ork").send({ ids: [idD] });
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idD] });
    const ok1 = await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    assert.equal(ok1.status, 200);
    const ap2 = await agent("post", "/approvals").send(approvalBody(taskD));
    const apr2 = ap2.body.approval_id as string;
    await lk("post", "/claims/delete", "ork").send({ ids: [idD] });
    await lk("post", "/claims/restore", "admin").send({ ids: [idD] });
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idD] });
    const ok2 = await lk("post", `/approvals/${apr2}/decision`, "ork").send({ decision: "ok" });
    assert.equal(ok2.status, 200);
  });

  it("pendingCount and dashboard omit archived claims", async () => {
    const taskE = 1101012;
    const idE = await seedClaim(taskE);
    const ap = await agent("post", "/approvals").send(approvalBody(taskE));
    assert.equal(ap.status, 201);
    const meBefore = await lk("get", "/me", "ork");
    assert.ok((meBefore.body.pendingCount as number) >= 1);
    const dashBefore = await lk("get", "/dashboard", "ork");
    const openBefore = dashBefore.body.summary.open as number;
    await lk("post", "/claims/archive", "ork").send({ ids: [idE] });
    const meAfter = await lk("get", "/me", "ork");
    assert.equal(meAfter.body.pendingCount, (meBefore.body.pendingCount as number) - 1);
    const dashAfter = await lk("get", "/dashboard", "ork");
    assert.equal(dashAfter.body.summary.open as number, openBefore - 1);
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idE] });
  });

  it("agent include_archived exposes archived claim and approvals", async () => {
    const taskF = 1101013;
    const idF = await seedClaim(taskF);
    await lk("post", "/claims/archive", "ork").send({ ids: [idF] });
    const hidden = await agent("get", `/claims/${taskF}`);
    assert.equal(hidden.status, 404);
    const shown = await agent("get", `/claims/${taskF}?include_archived=1`);
    assert.equal(shown.status, 200);
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idF] });
    const ap = await agent("post", "/approvals").send(approvalBody(taskF));
    assert.equal(ap.status, 201);
    await lk("post", "/claims/archive", "ork").send({ ids: [idF] });
    const list = await agent("get", "/approvals?status=pending&include_archived=1");
    assert.equal(list.status, 200);
    assert.ok((list.body.items as Array<{ approval_id: string }>).some((x) => x.approval_id === ap.body.approval_id));
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idF] });
  });

  it("deleted claim stays on arch tab until restore to active list", async () => {
    const taskG = 1101014;
    const idG = await seedClaim(taskG);
    await lk("post", "/claims/delete", "ork").send({ ids: [idG] });
    const list = await lk("get", "/claims", "admin");
    const row = (list.body.items as Array<{ id: string; list_bucket: string; deleted_at?: string }>).find((x) => x.id === idG);
    assert.equal(row?.list_bucket, "archive");
    assert.ok(row?.deleted_at);
    await lk("post", "/claims/restore", "admin").send({ ids: [idG] });
    const list2 = await lk("get", "/claims?tab=open", "ork");
    const openRow = (list2.body.items as Array<{ id: string; list_bucket: string }>).find((x) => x.id === idG);
    assert.equal(openRow?.list_bucket, "active");
  });

  it("rejects more than 200 ids and rolls back partial bulk on bad id", async () => {
    const tooMany = Array.from({ length: 201 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    const over = await lk("post", "/claims/archive", "ork").send({ ids: tooMany });
    assert.equal(over.status, 422);
    const before = await db.query<{ archived_at: Date | null }>("SELECT archived_at FROM ork_claims WHERE id=$1::uuid", [claimA]);
    assert.equal(before.rows[0]!.archived_at, null);
    const bad = await lk("post", "/claims/archive", "ork").send({
      ids: [claimA, "00000000-0000-4000-8000-000000000099"],
    });
    assert.equal(bad.status, 404);
    const after = await db.query<{ archived_at: Date | null }>("SELECT archived_at FROM ork_claims WHERE id=$1::uuid", [claimA]);
    assert.equal(after.rows[0]!.archived_at, null);
  });

  it("restricts restore and purge to deleted-claims admin", async () => {
    const taskH = 1101015;
    const idH = await seedClaim(taskH);
    await lk("post", "/claims/delete", "ork").send({ ids: [idH] });
    const restoreOrk = await lk("post", "/claims/restore", "ork").send({ ids: [idH] });
    assert.equal(restoreOrk.status, 403);
    const purgeOrk = await lk("post", "/claims/purge", "ork").send({ ids: [idH], confirm: String(taskH).slice(-4) });
    assert.equal(purgeOrk.status, 403);
    const restoreAdmin = await lk("post", "/claims/restore", "admin").send({ ids: [idH] });
    assert.equal(restoreAdmin.status, 200);
  });

  it("manual purge cascades related data, journal and audit claim ids", async () => {
    const taskI = 1101016;
    const idI = await seedClaim(taskI);
    const claimNo = String(taskI).slice(-4);
    const ap = await agent("post", "/approvals").send(approvalBody(taskI));
    assert.equal(ap.status, 201);
    await lk("post", "/claims/delete", "ork").send({ ids: [idI] });
    const purge = await lk("post", "/claims/purge", "admin").send({ ids: [idI], confirm: claimNo });
    assert.equal(purge.status, 200);
    const gone = await db.query("SELECT 1 FROM ork_claims WHERE id=$1::uuid", [idI]);
    assert.equal(gone.rowCount, 0);
    const apr = await db.query("SELECT 1 FROM ork_approvals WHERE claim_id=$1::uuid", [idI]);
    assert.equal(apr.rowCount, 0);
    const journal = await db.query("SELECT 1 FROM ork_claim_purge_journal WHERE claim_no=$1", [claimNo]);
    assert.equal(journal.rowCount, 1);
    const audit = await db.query<{ details: { claim_ids?: string[] } }>(
      `SELECT details FROM ork_audit_log WHERE action='claim.purge' ORDER BY created_at DESC LIMIT 1`,
    );
    assert.ok(audit.rows[0]?.details?.claim_ids?.includes(idI));
  });

  it("keeps lifecycle outbox events and cancels other pending agent events on archive", async () => {
    const taskJ = 1101017;
    const idJ = await seedClaim(taskJ);
    const b24 = String(taskJ);
    await db.query(
      `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload, status)
       VALUES ($1, 'claim.stage_changed', $2::jsonb, 'pending')
       ON CONFLICT (delivery_id) DO NOTHING`,
      [`test-stage-${taskJ}`, JSON.stringify({ claim_b24_task_id: Number(taskJ) })],
    );
    await lk("post", "/claims/archive", "ork").send({ ids: [idJ] });
    const stage = await db.query(
      `SELECT status FROM ork_agent_webhook_outbox WHERE delivery_id=$1`,
      [`test-stage-${taskJ}`],
    );
    assert.equal(stage.rowCount, 0);
    const life = await db.query(
      `SELECT 1 FROM ork_agent_webhook_outbox WHERE status='pending' AND event_type='claim.archived' AND payload->>'claim_b24_task_id'=$1`,
      [b24],
    );
    assert.equal(life.rowCount, 1);
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idJ] });
  });

  it("excludes archived claims from decided_today and waiting_second approval tabs", async () => {
    const taskK = 1101018;
    const idK = await seedClaim(taskK);
    const ap = await agent("post", "/approvals").send(approvalBody(taskK));
    assert.equal(ap.status, 201);
    const aprId = ap.body.approval_id as string;
    await db.query(
      `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason, approver_slot, decision)
       VALUES ($1, $2::uuid, 'sales_head', 'threshold', 2, NULL)`,
      [aprId, users.rop!.id],
    );
    await db.query(
      `UPDATE ork_approval_approvers SET decision='ok', decided_at=NOW() WHERE approval_id=$1 AND user_id=$2::uuid`,
      [aprId, users.ork!.id],
    );
    await db.query(`UPDATE ork_approvals SET awaiting_second=TRUE WHERE id=$1`, [aprId]);
    const waitSecond = await lk("get", "/approvals?tab=waiting_second", "ork");
    assert.ok((waitSecond.body.items as Array<{ id: string }>).some((x) => x.id === aprId));
    await lk("post", "/claims/archive", "ork").send({ ids: [idK] });
    const waitAfter = await lk("get", "/approvals?tab=waiting_second", "ork");
    assert.ok(!(waitAfter.body.items as Array<{ id: string }>).some((x) => x.id === aprId));
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idK] });
    await lk("post", `/approvals/${aprId}/decision`, "rop").send({ decision: "ok" });
    const decided = await lk("get", "/approvals?tab=decided_today", "ork");
    assert.ok((decided.body.items as Array<{ id: string }>).some((x) => x.id === aprId));
    await lk("post", "/claims/archive", "ork").send({ ids: [idK] });
    const decidedAfter = await lk("get", "/approvals?tab=decided_today", "ork");
    assert.ok(!(decidedAfter.body.items as Array<{ id: string }>).some((x) => x.id === aprId));
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idK] });
  });

  it("shows deleted repeat in similar_cases with Повтор link target for admin", async () => {
    const taskOrig = 1101019;
    const taskRep = 1101020;
    const idOrig = await seedClaim(taskOrig);
    const idRep = await seedClaim(taskRep, { repeat_of: [taskOrig] });
    await lk("post", "/claims/delete", "ork").send({ ids: [idOrig] });
    const card = await lk("get", `/claims/${idRep}`, "admin");
    assert.equal(card.status, 200);
    const similar = card.body.similar_cases as Array<{ id: string; relation: string; is_deleted: boolean }>;
    const hit = similar.find((s) => s.id === idOrig);
    assert.ok(hit);
    assert.equal(hit!.relation, "repeat");
    assert.equal(hit!.is_deleted, true);
    await lk("post", "/claims/restore", "admin").send({ ids: [idOrig] });
  });

  it("blocks srv, manual, take, compensation, expert, approval, draft and release on archived and deleted", async () => {
    const taskL = 1101021;
    const idL = await seedClaim(taskL, { category: "SRV", stage: "F4" });
    await lk("post", `/claims/${idL}/take-manual`, "ork");
    await lk("post", "/claims/archive", "ork").send({ ids: [idL] });
    const srvArch = await lk("patch", `/claims/${idL}/srv`, "ork").send({ srv_contractor_name: "X" });
    assert.equal(srvArch.status, 409);
    const expertArch = await lk("post", `/claims/${idL}/expert-requests`, "ork").send({ expert_user_id: users.expert!.id, question: "?" });
    assert.equal(expertArch.status, 409);
    const compArch = await lk("post", `/claims/${idL}/compensation`, "ork").send({ amount: 10 });
    assert.equal(compArch.status, 409);
    const apprArch = await lk("post", `/claims/${idL}/approval-requests`, "ork").send({ stage: "P4", question: "?" });
    assert.equal(apprArch.status, 409);
    const relArch = await lk("post", `/claims/${idL}/release-manual`, "ork");
    assert.equal(relArch.status, 409);
    const beforeComp = await db.query<{ stage: string }>("SELECT stage FROM ork_claims WHERE id=$1::uuid", [idL]);
    const draftArch = await lk("post", `/claims/${idL}/drafts/client_reply/decision`, "ork").send({ decision: "agreed" });
    assert.ok(draftArch.status === 409 || draftArch.status === 404);
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idL] });
    await lk("post", "/claims/delete", "ork").send({ ids: [idL], reason: "t" });
    const srvDel = await lk("patch", `/claims/${idL}/srv`, "ork").send({ srv_contractor_name: "Y" });
    assert.equal(srvDel.status, 404);
    const expertDel = await lk("post", `/claims/${idL}/expert-requests`, "ork").send({ expert_user_id: users.expert!.id, question: "?" });
    assert.equal(expertDel.status, 404);
    assert.notEqual(expertDel.body.error?.code, "NOT_SRV");
    const compDel = await lk("post", `/claims/${idL}/compensation`, "ork").send({ amount: 10 });
    assert.equal(compDel.status, 404);
    const manualDel = await lk("patch", `/claims/${idL}/manual`, "ork").send({ status_label: "x" });
    assert.equal(manualDel.status, 404);
    assert.notEqual(manualDel.body.error?.code, "NOT_MANUAL");
    const takeDel = await lk("post", `/claims/${idL}/take-manual`, "ork");
    assert.equal(takeDel.status, 404);
    const afterComp = await db.query<{ stage: string }>("SELECT stage FROM ork_claims WHERE id=$1::uuid", [idL]);
    assert.equal(afterComp.rows[0]!.stage, beforeComp.rows[0]!.stage);
    await lk("post", "/claims/restore", "admin").send({ ids: [idL] });
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idL] });
  });

  it("restore active deleted claim revives open list and pending approval", async () => {
    const taskP = 1101030;
    const idP = await seedClaim(taskP);
    const ap = await agent("post", "/approvals").send(approvalBody(taskP));
    assert.equal(ap.status, 201);
    const aprId = ap.body.approval_id as string;
    const me0 = await lk("get", "/me", "ork");
    const pending0 = me0.body.pendingCount as number;
    await lk("post", "/claims/delete", "ork").send({ ids: [idP], reason: "t" });
    await lk("post", "/claims/restore", "admin").send({ ids: [idP] });
    const archCol = await db.query<{ archived_at: Date | null }>("SELECT archived_at FROM ork_claims WHERE id=$1::uuid", [idP]);
    assert.equal(archCol.rows[0]!.archived_at, null);
    const card = await lk("get", `/claims/${idP}`, "ork");
    assert.equal(card.body.lifecycle_mode, "active");
    const list = await lk("get", "/claims?tab=open", "ork");
    const item = (list.body.items as Array<{ id: string; list_bucket: string }>).find((x) => x.id === idP);
    assert.equal(item?.list_bucket, "active");
    const ev = await db.query<{ text: string }>(
      `SELECT text FROM ork_claim_events WHERE claim_id=$1::uuid AND kind='claim_restored' ORDER BY created_at DESC LIMIT 1`,
      [idP],
    );
    assert.equal(ev.rows[0]!.text, "Восстановлена после удаления");
    const waiting = await lk("get", "/approvals?tab=waiting_me", "ork");
    assert.ok((waiting.body.items as Array<{ id: string }>).some((x) => x.id === aprId));
    const me1 = await lk("get", "/me", "ork");
    assert.equal(me1.body.pendingCount, pending0);
  });

  it("restore archived deleted claim stays in archive with inactive approval", async () => {
    const taskQ = 1101031;
    const idQ = await seedClaim(taskQ);
    const ap = await agent("post", "/approvals").send(approvalBody(taskQ));
    assert.equal(ap.status, 201);
    const aprId = ap.body.approval_id as string;
    await lk("post", "/claims/archive", "ork").send({ ids: [idQ] });
    const archBefore = await db.query<{ archived_at: Date | null }>("SELECT archived_at FROM ork_claims WHERE id=$1::uuid", [idQ]);
    assert.ok(archBefore.rows[0]!.archived_at);
    await lk("post", "/claims/delete", "ork").send({ ids: [idQ], reason: "t" });
    await lk("post", "/claims/restore", "admin").send({ ids: [idQ] });
    const archAfter = await db.query<{ archived_at: Date | null }>("SELECT archived_at FROM ork_claims WHERE id=$1::uuid", [idQ]);
    assert.ok(archAfter.rows[0]!.archived_at);
    const card = await lk("get", `/claims/${idQ}`, "ork");
    assert.equal(card.body.lifecycle_mode, "archived");
    const dec = await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    assert.equal(dec.status, 409);
    assert.equal(dec.body.error.code, "claim_archived");
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idQ] });
  });

  it("unarchive deleted id as specialist returns 404", async () => {
    const taskM = 1101022;
    const idM = await seedClaim(taskM);
    await lk("post", "/claims/delete", "ork").send({ ids: [idM] });
    const un = await lk("post", "/claims/unarchive", "ork").send({ ids: [idM] });
    assert.equal(un.status, 404);
    await lk("post", "/claims/restore", "admin").send({ ids: [idM] });
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idM] });
  });

  it("omits deleted repeat_of for non-admin GET claim", async () => {
    const taskO = 1101023;
    const taskR = 1101024;
    const idO = await seedClaim(taskO);
    const idRep = await seedClaim(taskR, { repeat_of: [taskO] });
    await lk("post", "/claims/delete", "ork").send({ ids: [idO] });
    const card = await lk("get", `/claims/${idRep}`, "ork");
    assert.equal(card.status, 200);
    const rep = card.body.claim.repeat_of as string[];
    assert.ok(!rep.includes(String(taskO)));
    const adminCard = await lk("get", `/claims/${idRep}`, "admin");
    assert.ok((adminCard.body.claim.repeat_of as string[]).includes(String(taskO)));
    await lk("post", "/claims/restore", "admin").send({ ids: [idO] });
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idO] });
  });

  it("approval inbox reminders omit archived claims", async () => {
    const taskN = 1101025;
    const idN = await seedClaim(taskN);
    const ap = await agent("post", "/approvals").send(approvalBody(taskN));
    const aprId = ap.body.approval_id as string;
    await db.query(
      `INSERT INTO ork_approver_reminder_inbox (user_id, approval_id, claim_id, reminder_type, summary)
       VALUES ($1::uuid, $2, $3::uuid, 'pre_due', 'test')
       ON CONFLICT DO NOTHING`,
      [users.ork!.id, aprId, idN],
    );
    const before = await lk("get", "/approvals?tab=inbox", "ork");
    assert.ok((before.body.reminders as Array<{ claim_id: string }>).some((r) => r.claim_id === idN));
    await lk("post", "/claims/archive", "ork").send({ ids: [idN] });
    const after = await lk("get", "/approvals?tab=inbox", "ork");
    assert.ok(!(after.body.reminders as Array<{ claim_id: string }>).some((r) => r.claim_id === idN));
    await lk("post", "/claims/unarchive", "ork").send({ ids: [idN] });
  });

  it("purge worker exposes stop handle", async () => {
    const { startOrkClaimPurgeWorker } = await import("../../src/ork/claim-lifecycle");
    const worker = startOrkClaimPurgeWorker(db, 60_000_000);
    assert.equal(typeof worker.stop, "function");
    worker.stop();
  });
});