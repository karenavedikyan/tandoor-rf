import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { createMcpToken } from "../../src/mcp/tokens";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const users: Record<string, { id: string; email: string }> = {};
const cookies: Record<string, string> = {};
const hookBodies: Array<Record<string, unknown>> = [];

function agent(method: "put" | "post" | "get" | "patch", path: string) {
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

function mcpRpc(auth: string, tool: string, args: Record<string, unknown> = {}) {
  return request(app)
    .post("/api/mcp")
    .set("Authorization", `Bearer ${auth}`)
    .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } });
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
    drafts: [{ kind: "warehouse_request", text: "Текст черновика v1" }],
  };
}

describe("ORK claim human actions", { concurrency: false }, () => {
  let claimId = "";
  let taskId = 1099001;
  let mcpExecutor = "";
  let executorUserId = "";

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    process.env.AGENT_WEBHOOK_URL = "http://127.0.0.1:9/hook";
    process.env.AGENT_WEBHOOK_TOKEN = "token";
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });
    setOrkWebhookFetchForTests((async (_url, init) => {
      hookBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("{}", { status: 200 });
    }) as typeof fetch);

    for (const [key, role] of [["admin", "admin"], ["ork", "manager"], ["outsider", "manager"]] as const) {
      const email = `ork-actions-${key}@test.local`;
      const u = await createTestUser({ databaseUrl: url, email, password: PASSWORD, fullName: `ORK ${key}`, role });
      users[key] = { id: u.id, email };
    }
    executorUserId = (
      await createTestUser({
        databaseUrl: url,
        email: "ork-actions-coord@test.local",
        password: PASSWORD,
        fullName: "Координатор 2",
        role: "manager",
      })
    ).id;

    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const key of Object.keys(users)) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
        email: users[key]!.email,
        password: PASSWORD,
      });
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }
    await lk("put", `/admin/profiles/${users.ork!.id}`, "admin").send({ ork_role: "ork_head", b24_user_id: 991100 }).expect(200);
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', 991102, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_executor', b24_user_id=991102, active=TRUE`,
      [executorUserId],
    );
    await db.query(`UPDATE users SET b24_user_id=991102 WHERE id=$1::uuid`, [executorUserId]);

    mcpExecutor = (
      await createMcpToken(db, { userId: users.admin!.id, label: "exec", createdBy: users.admin!.id, orkExecutor: true })
    ).token;

    const put = await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    assert.equal(put.status, 201);
    claimId = put.body.claim_id as string;
    await db.query(`UPDATE ork_settings SET executor='cowork' WHERE id=1`);
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  beforeEach(() => {
    hookBodies.length = 0;
  });

  it("assigns responsible and emits claim.assigned", async () => {
    const r = await lk("patch", `/claims/${claimId}/assign`, "ork").send({ user_id: executorUserId });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.message, /ответственный/);
    const row = await db.query(`SELECT responsible_user_id::text FROM ork_claims WHERE id=$1::uuid`, [claimId]);
    assert.equal(row.rows[0]!.responsible_user_id, executorUserId);
    const out = await db.query(
      `SELECT event_type, payload FROM ork_agent_webhook_outbox WHERE event_type='claim.assigned' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(out.rowCount, 1);
    assert.equal(out.rows[0]!.payload.assignee.user_id, executorUserId);
    const ev = await db.query(`SELECT kind FROM ork_claim_events WHERE claim_id=$1::uuid AND kind='claim_assigned'`, [claimId]);
    assert.equal(ev.rowCount, 1);
  });

  it("forbids assign for outsider", async () => {
    const r = await lk("patch", `/claims/${claimId}/assign`, "outsider").send({ user_id: executorUserId });
    assert.equal(r.status, 403);
  });

  it("stage unchanged does not write outbox", async () => {
    const before = await db.query(`SELECT COUNT(*)::int AS n FROM ork_agent_webhook_outbox`);
    const r = await lk("patch", `/claims/${claimId}`, "ork").send({ stage: "P4" });
    assert.equal(r.status, 200);
    assert.equal(r.body.message, "Этап не изменился");
    const after = await db.query(`SELECT COUNT(*)::int AS n FROM ork_agent_webhook_outbox`);
    assert.equal(after.rows[0]!.n, before.rows[0]!.n);
  });

  it("comments carry category in outbox", async () => {
    const r = await lk("post", `/claims/${claimId}/comments`, "ork").send({ text: "Заметка", category: "MK" });
    assert.equal(r.status, 200);
    const out = await db.query(
      `SELECT payload FROM ork_agent_webhook_outbox WHERE event_type='claim.comment' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(out.rows[0]!.payload.category, "MK");
  });

  it("GET claim and MCP ork_claim_get include snapshot fields", async () => {
    await db.query(`UPDATE ork_settings SET executor='agents' WHERE id=1`);
    const get = await agent("get", `/claims/${taskId}`);
    assert.equal(get.status, 200);
    assert.ok(get.body.responsible);
    assert.ok(Array.isArray(get.body.drafts));
    await db.query(`UPDATE ork_settings SET executor='cowork' WHERE id=1`);
    const mcp = await mcpRpc(mcpExecutor, "ork_claim_get", { b24_task_id: taskId });
    assert.equal(mcp.status, 200);
    const text = JSON.stringify(mcp.body);
    assert.ok(text.includes("responsible") || text.includes("drafts"));
  });

  it("executor inactive blocks agent GET without writes", async () => {
    await db.query(`UPDATE ork_settings SET executor='cowork' WHERE id=1`);
    const before = await db.query(`SELECT COUNT(*)::int AS n FROM ork_agent_webhook_outbox`);
    const get = await agent("get", `/claims/${taskId}`);
    assert.equal(get.status, 409);
    assert.equal(get.body.error.code, "EXECUTOR_INACTIVE");
    const after = await db.query(`SELECT COUNT(*)::int AS n FROM ork_agent_webhook_outbox`);
    assert.equal(after.rows[0]!.n, before.rows[0]!.n);
  });

  it("approval request inserts one approver per slot with explicit slot-1 user", async () => {
    const r = await lk("post", `/claims/${claimId}/approval-requests`, "ork").send({
      stage: "P4",
      approver_user_id: executorUserId,
      question: "Нужно подтверждение решения",
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const aprId = r.body.approval_id as string;
    assert.ok(aprId);
    const rows = await db.query<{ user_id: string }>(
      `SELECT user_id::text FROM ork_approval_approvers WHERE approval_id = $1`,
      [aprId],
    );
    const ids = rows.rows.map((x) => x.user_id);
    assert.equal(new Set(ids).size, ids.length, "duplicate approver user_id");
    assert.ok(ids.includes(executorUserId));
  });

  it("decides unlinked draft and resets on agent text change", async () => {
    const d = await lk("post", `/claims/${claimId}/drafts/warehouse_request/decision`, "ork").send({ decision: "agreed" });
    assert.equal(d.status, 200);
    const out = await db.query(
      `SELECT 1 FROM ork_agent_webhook_outbox WHERE event_type='claim.draft_decided' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(out.rowCount, 1);
    const body = claimBody(taskId);
    body.drafts = [{ kind: "warehouse_request", text: "Текст черновика v2" }];
    await agent("put", `/claims/${taskId}`).send(body);
    const row = await db.query(`SELECT draft_decisions FROM ork_claims WHERE id=$1::uuid`, [claimId]);
    assert.equal(Object.keys(row.rows[0]!.draft_decisions || {}).length, 0);
  });
});