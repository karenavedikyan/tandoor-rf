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

function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    client: { name: `Клиент ${taskId}` },
    manager: { name: "Менеджер", b24_id: 991101 },
    fields: { product: "Дверь" },
    category: "VH",
    stage: "P4",
    test_mode: true,
  };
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
});