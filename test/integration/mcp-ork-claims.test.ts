import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import request from "supertest";
import { closePool, resetPoolForTests } from "../../src/db/pool";
import { createMcpToken } from "../../src/mcp/tokens";
import { resetMcpRateLimitForTests } from "../../src/mcp/rate-limit";
import { resetMcpProtocolStateForTests } from "../../src/mcp/protocol";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { MCP_ORK_CLAIM_UPSERT_SCHEMA } from "../../src/mcp/tools/ork-executor-schemas";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: ReturnType<typeof import("../../src/server").createApp>;
let adminId = "";
let expertDirectorId = "";
let adminToken = "";
let expertDirectorToken = "";
let claimVhId = "";
let claimMkId = "";

function rpc(auth: string, params: { name: string; arguments: Record<string, unknown> }) {
  return request(app)
    .post("/api/mcp")
    .set("Authorization", auth)
    .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
}

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/tasks/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: `Клиент ${taskId}`, inn: "231234567890", phone: "+7 918 000-00-00", is_top: false, is_key: false },
    manager: { name: "Менеджер", b24_id: 501 },
    fields: {
      realization_no: "Р-1",
      realization_date: "2026-12-01",
      appeal_date: "2026-12-10",
      product: "Продукт",
      qty: 1,
      defect_reason: "Дефект",
      client_requirement: "Замена",
      media: [],
    },
    category: "VH",
    type: "defect",
    stage: "P4",
    sla: { client_reply_due: "2020-01-01T12:00:00+03:00", decision_due: "2020-01-01T18:00:00+03:00" },
    amount_estimate: 0,
    repeat_of: [],
    agent_blocks: [],
    drafts: [],
    test_mode: true,
    ...over,
  };
}

function agentPut(taskId: number, over: Record<string, unknown> = {}) {
  return request(app)
    .put(`/api/ork/v1/claims/${taskId}`)
    .set("Authorization", `Bearer ${AGENT_KEY}`)
    .set("Content-Type", "application/json")
    .send(claimBody(taskId, over));
}

describe("MCP ork_claims filters and dates", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 2 });

    adminId = (
      await createTestUser({
        databaseUrl: url,
        email: "mcp-ork-admin@example.test",
        fullName: "MCP ORK Admin",
        role: "admin",
        password: PASSWORD,
      })
    ).id;
    expertDirectorId = (
      await createTestUser({
        databaseUrl: url,
        email: "mcp-ork-expert-dir@example.test",
        fullName: "MCP ORK Expert Director",
        role: "director",
        password: PASSWORD,
      })
    ).id;

    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active, expert_categories)
       VALUES ($1::uuid, 'project_expert', TRUE, ARRAY['VH']::text[])
       ON CONFLICT (user_id) DO UPDATE SET ork_role = 'project_expert', active = TRUE, expert_categories = ARRAY['VH']::text[]`,
      [expertDirectorId],
    );

    adminToken = (await createMcpToken(db, { userId: adminId, label: "ork-admin", createdBy: adminId })).token;
    expertDirectorToken = (
      await createMcpToken(db, { userId: expertDirectorId, label: "ork-expert-dir", createdBy: adminId })
    ).token;

    const { createApp } = await import("../../src/server");
    app = createApp();
    resetMcpRateLimitForTests();
    resetMcpProtocolStateForTests();

    assert.equal((await agentPut(1056301)).status, 201);
    assert.equal((await agentPut(1056302, { category: "MK" })).status, 201);
    claimVhId = (
      await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id = 1056301")
    ).rows[0]!.id;
    claimMkId = (
      await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id = 1056302")
    ).rows[0]!.id;
  });

  after(async () => {
    await db?.end();
    await closePool();
  });

  function parseItems(body: { result?: { structuredContent?: { items?: unknown[] }; isError?: boolean } }) {
    assert.equal(body.result?.isError, undefined);
    const items = body.result?.structuredContent?.items;
    assert.ok(Array.isArray(items));
    return items as Array<Record<string, unknown>>;
  }

  for (const status of ["all", "overdue", "waiting_me"] as const) {
    it(`admin ork_claims status=${status} responds without server error`, async () => {
      const r = await rpc(`Bearer ${adminToken}`, { name: "ork_claims", arguments: { status } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      parseItems(r.body);
    });

    it(`expert director ork_claims status=${status} responds without server error`, async () => {
      const r = await rpc(`Bearer ${expertDirectorToken}`, { name: "ork_claims", arguments: { status } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      parseItems(r.body);
    });
  }

  it("director with project_expert sees all claims as LK director", async () => {
    const r = await rpc(`Bearer ${expertDirectorToken}`, { name: "ork_claims", arguments: { status: "all" } });
    const ids = parseItems(r.body).map((row) => row.id);
    assert.ok(ids.includes(claimVhId));
    assert.ok(ids.includes(claimMkId));
  });

  it("admin sees both seeded claims", async () => {
    const r = await rpc(`Bearer ${adminToken}`, { name: "ork_claims", arguments: { status: "all", limit: 50 } });
    const ids = parseItems(r.body).map((row) => row.id);
    assert.ok(ids.includes(claimVhId));
    assert.ok(ids.includes(claimMkId));
  });

  it("upsert schema documents agent_blocks task status kind", () => {
    const props = (MCP_ORK_CLAIM_UPSERT_SCHEMA.properties as { agent_blocks: { items: { properties: Record<string, unknown> } } })
      .agent_blocks.items.properties;
    assert.ok(props.task);
    assert.ok(props.status);
    assert.ok(props.kind);
  });

  it("returns created_at and updated_at as ISO strings", async () => {
    const r = await rpc(`Bearer ${adminToken}`, { name: "ork_claims", arguments: { status: "all", limit: 5 } });
    const row = parseItems(r.body).find((item) => item.id === claimVhId);
    assert.ok(row);
    for (const field of ["created_at", "updated_at"] as const) {
      const value = row![field];
      assert.equal(typeof value, "string");
      assert.ok(!Number.isNaN(Date.parse(String(value))));
    }
  });
});