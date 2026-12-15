import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { attemptAgentDelivery, deliverDueAgentEvents, enqueueAgentEvent, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { createMcpToken } from "../../src/mcp/tokens";
import { resetMcpRateLimitForTests } from "../../src/mcp/rate-limit";
import { resetMcpProtocolStateForTests } from "../../src/mcp/protocol";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const AGENT_TOKEN = "agent-webhook-token-123";
const WEBHOOK_URL = "http://127.0.0.1:9/agent-hook";

const hookCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];

const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  hookCalls.push({
    url: String(url),
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  });
  return new Response("{}", { status: 200 });
}) as typeof fetch;

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};

function agent(method: "put" | "post" | "get", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "put" | "post", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

function mcpRpc(auth: string, tool: string, args: Record<string, unknown> = {}, id = 10) {
  return request(app)
    .post("/api/mcp")
    .set("Authorization", `Bearer ${auth}`)
    .send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } });
}

function claimPayload(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    client: { name: `Клиент ${taskId}` },
    manager: { name: "Менеджер", b24_id: 991002 },
    fields: { product: "Дверь", defect_reason: "Брак" },
    category: "VH",
    stage: "P4",
    test_mode: true,
  };
}

function approvalPayload(taskId: number) {
  return {
    claim_b24_task_id: taskId,
    stage: "P4",
    approver_roles: ["ork_head"],
    approver_b24_ids: [991002],
    question: "Подтвердить замену?",
    options: ["ok", "no", "edit"],
    due_at: "2026-12-20T12:00:00+03:00",
    priority: "normal",
  };
}

async function login(email: string, key: string) {
  const res = await request(app)
    .post("/api/auth/login")
    .set({ Origin: ORIGIN, "Content-Type": "application/json" })
    .send({ email, password: PASSWORD });
  cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

async function setExecutor(value: "agents" | "cowork") {
  await db.query(`UPDATE ork_settings SET executor=$1 WHERE id=1`, [value]);
}

async function clearWebhookOutbox() {
  await db.query(`DELETE FROM ork_agent_webhook_outbox`);
}

describe("ORK executor switch", { concurrency: false }, () => {
  let adminId = "";
  let directorId = "";
  let mcpPlain = "";
  let mcpExecutor = "";

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    process.env.AGENT_WEBHOOK_URL = WEBHOOK_URL;
    process.env.AGENT_WEBHOOK_TOKEN = AGENT_TOKEN;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });
    setOrkWebhookFetchForTests(mockFetch);

    adminId = (
      await createTestUser({
        databaseUrl: url,
        email: "ork-ex-admin@test.local",
        fullName: "ORK Ex Admin",
        role: "admin",
        password: PASSWORD,
      })
    ).id;
    directorId = (
      await createTestUser({
        databaseUrl: url,
        email: "ork-ex-director@test.local",
        fullName: "ORK Ex Director",
        role: "director",
        password: PASSWORD,
      })
    ).id;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_admin', 991001, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_admin', active=TRUE`,
      [adminId],
    );
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_head', 991002, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', active=TRUE`,
      [directorId],
    );

    mcpPlain = (await createMcpToken(db, { userId: adminId, label: "plain", createdBy: adminId })).token;
    mcpExecutor = (
      await createMcpToken(db, { userId: adminId, label: "executor", createdBy: adminId, orkExecutor: true })
    ).token;

    const { createApp } = await import("../../src/server");
    app = createApp();
    await login("ork-ex-admin@test.local", "admin");
    await login("ork-ex-director@test.local", "director");
    resetMcpRateLimitForTests();
    resetMcpProtocolStateForTests();
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  beforeEach(async () => {
    hookCalls.length = 0;
    await clearWebhookOutbox();
    await setExecutor("agents");
  });

  it("GET /executor always responds; other v1 routes 409 when cowork", async () => {
    await setExecutor("cowork");
    const ex = await agent("get", "/executor");
    assert.equal(ex.status, 200);
    assert.deepEqual(ex.body, { executor: "cowork", active: false });

    const blocked = await agent("get", "/approval-rules");
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "EXECUTOR_INACTIVE");

    await setExecutor("agents");
    const ok = await agent("get", "/approval-rules");
    assert.equal(ok.status, 200);
  });

  it("webhook worker skips delivery without touching attempts when cowork", async () => {
    const outboxId = await enqueueAgentEvent(db, "exec-test:1", "claim.comment", { ping: true });
    assert.ok(outboxId);
    const before = await db.query<{ attempts: number }>(`SELECT attempts FROM ork_agent_webhook_outbox WHERE id=$1`, [outboxId]);
    await setExecutor("cowork");
    await deliverDueAgentEvents(db, 10);
    assert.equal(hookCalls.length, 0);
    const after = await db.query<{ attempts: number; status: string }>(
      `SELECT attempts, status FROM ork_agent_webhook_outbox WHERE id=$1`,
      [outboxId],
    );
    assert.equal(after.rows[0]?.attempts, before.rows[0]?.attempts);
    assert.equal(after.rows[0]?.status, "pending");
  });

  it("pending event created under cowork delivers after switch back to agents", async () => {
    await setExecutor("cowork");
    const outboxId = await enqueueAgentEvent(db, "exec-test:2", "claim.comment", { n: 2 });
    assert.ok(outboxId);
    await deliverDueAgentEvents(db, 10);
    assert.equal(hookCalls.length, 0);
    await setExecutor("agents");
    await attemptAgentDelivery(db, outboxId!);
    assert.equal(hookCalls.length, 1);
    const row = await db.query<{ status: string; consumed_by: string | null }>(
      `SELECT status, consumed_by FROM ork_agent_webhook_outbox WHERE id=$1`,
      [outboxId],
    );
    assert.equal(row.rows[0]?.status, "delivered");
    assert.equal(row.rows[0]?.consumed_by, "agents");
  });

  it("MCP executor tools visibility and EXECUTOR_INACTIVE on agents", async () => {
    const listPlainCall = await mcpRpc(mcpPlain, "ork_executor_status");
    assert.equal(listPlainCall.body.result?.isError, true);
    assert.equal(listPlainCall.body.result?.structuredContent?.code, "FORBIDDEN");

    const listRes = await request(app)
      .post("/api/mcp")
      .set("Authorization", `Bearer ${mcpExecutor}`)
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = (listRes.body.result?.tools ?? []).map((t: { name: string }) => t.name);
    assert.ok(names.includes("ork_executor_status"));
    assert.ok(names.includes("ork_claim_upsert"));

    const plainNames = (
      await request(app)
        .post("/api/mcp")
        .set("Authorization", `Bearer ${mcpPlain}`)
        .send({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    ).body.result?.tools?.map((t: { name: string }) => t.name) ?? [];
    assert.ok(!plainNames.includes("ork_claim_upsert"));

    const statusAgents = await mcpRpc(mcpExecutor, "ork_executor_status", {}, 3);
    assert.equal(statusAgents.body.result?.isError, undefined);
    assert.equal(statusAgents.body.result?.structuredContent?.executor, "agents");

    const writeAgents = await mcpRpc(mcpExecutor, "ork_claim_log", { b24_task_id: 1, text: "x" }, 4);
    assert.equal(writeAgents.body.result?.isError, true);
    assert.equal(writeAgents.body.result?.structuredContent?.code, "EXECUTOR_INACTIVE");
  });

  it("ork_event_ack: pending, cowork replay, agent conflict", async () => {
    await setExecutor("cowork");
    const pendingId = await enqueueAgentEvent(db, "ack:pending", "claim.comment", { a: 1 });
    const ack = await mcpRpc(mcpExecutor, "ork_event_ack", { id: pendingId }, 20);
    assert.notEqual(ack.body.result?.isError, true);

    const agentDelivered = await enqueueAgentEvent(db, "ack:agents", "claim.comment", { a: 2 });
    await db.query(
      `UPDATE ork_agent_webhook_outbox SET status='delivered', consumed_by='agents', delivered_at=NOW() WHERE id=$1`,
      [agentDelivered],
    );
    const conflict = await mcpRpc(mcpExecutor, "ork_event_ack", { id: agentDelivered }, 21);
    assert.equal(conflict.body.result?.isError, true);
    assert.equal(conflict.body.result?.structuredContent?.code, "CONFLICT");

    const replay = await mcpRpc(mcpExecutor, "ork_event_ack", { id: pendingId }, 22);
    assert.notEqual(replay.body.result?.isError, true);

    const nullConsumed = await enqueueAgentEvent(db, "ack:null", "claim.comment", { a: 3 });
    await db.query(
      `UPDATE ork_agent_webhook_outbox SET status='delivered', consumed_by=NULL, delivered_at=NOW() WHERE id=$1`,
      [nullConsumed],
    );
    const nullConflict = await mcpRpc(mcpExecutor, "ork_event_ack", { id: nullConsumed }, 23);
    assert.equal(nullConflict.body.result?.isError, true);
    assert.equal(nullConflict.body.result?.structuredContent?.code, "CONFLICT");
  });

  it("ork_events includes failed status", async () => {
    await setExecutor("cowork");
    const failedId = await enqueueAgentEvent(db, "events:failed", "claim.comment", { x: 1 });
    await db.query(`UPDATE ork_agent_webhook_outbox SET status='failed' WHERE id=$1`, [failedId]);
    const res = await mcpRpc(mcpExecutor, "ork_events", { limit: 20 }, 24);
    const items = res.body.result?.structuredContent?.items as Array<{ id: number }>;
    assert.ok(items?.some((row) => row.id === failedId));
  });

  it("mcp ork_approval_request idempotency does not create duplicate", async () => {
    await setExecutor("cowork");
    const taskId = 9_900_001;
    const upsert = await mcpRpc(mcpExecutor, "ork_claim_upsert", claimPayload(taskId), 30);
    assert.notEqual(upsert.body.result?.isError, true);

    const body = { ...approvalPayload(taskId), idempotency_key: "mcp-apr-dup-1" };
    const first = await mcpRpc(mcpExecutor, "ork_approval_request", body, 31);
    assert.notEqual(first.body.result?.isError, true);
    const approvalId = first.body.result?.structuredContent?.approval_id as string;
    assert.ok(approvalId);

    const second = await mcpRpc(mcpExecutor, "ork_approval_request", body, 32);
    assert.notEqual(second.body.result?.isError, true);
    assert.equal(second.body.result?.structuredContent?.approval_id, approvalId);

    const count = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approvals WHERE id=$1`,
      [approvalId],
    );
    assert.equal(count.rows[0]?.n, "1");
  });

  it("PUT executor non-admin forbidden; invalid threshold does not change executor", async () => {
    const forbidden = await lk("put", "/admin/settings", "director").send({ executor: "cowork" });
    assert.equal(forbidden.status, 403);

    const denied = await lk("put", "/admin/settings", "admin").send({ executor: "cowork", thresholdRub: -1 });
    assert.equal(denied.status, 422);
    const unchanged = await db.query<{ executor: string }>(`SELECT executor FROM ork_settings WHERE id=1`);
    assert.equal(unchanged.rows[0]?.executor, "agents");

    const ok = await lk("put", "/admin/settings", "admin").send({ executor: "cowork" });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.executor, "cowork");

    const audit = await db.query<{ details: { before?: string; after?: string } }>(
      `SELECT details FROM ork_audit_log WHERE action='admin.executor_change' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(audit.rows[0]?.details?.before, "agents");
    assert.equal(audit.rows[0]?.details?.after, "cowork");

    await lk("put", "/admin/settings", "admin").send({ executor: "agents" });
  });

  it("agent-link status hides retry when cowork; agents API returns cowork card data", async () => {
    await setExecutor("cowork");
    const res = await lk("get", "/agent-link", "admin");
    assert.equal(res.status, 200);
    assert.equal(res.body.executor, "cowork");
    assert.equal(res.body.canRetry, false);
    assert.match(res.body.message, /Cowork/);

    const agents = await lk("get", "/agents", "admin");
    assert.equal(agents.status, 200);
    assert.equal(agents.body.executor, "cowork");
    assert.ok(Array.isArray(agents.body.items));
    assert.equal(agents.body.items.length, 0);
    assert.equal(typeof agents.body.openClaimsCount, "number");
  });
});