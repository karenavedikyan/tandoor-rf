import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import request from "supertest";
import { closePool, resetPoolForTests } from "../../src/db/pool";
import { createMcpToken, revokeMcpToken } from "../../src/mcp/tokens";
import { resetMcpRateLimitForTests } from "../../src/mcp/rate-limit";
import { getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv, createTestUser } from "../helpers/test-db";

const PASSWORD = "SyntheticOnlyPassword123!";
let db: Pool;
let app: ReturnType<typeof import("../../src/server").createApp>;
let adminId = "";
let directorId = "";
let managerId = "";
let adminToken = "";
let directorToken = "";
let revokedToken = "";

function rpc(auth: string, method: string, params?: unknown, id = 1) {
  return request(app)
    .post("/api/mcp")
    .set("Authorization", auth)
    .send({ jsonrpc: "2.0", id, method, params });
}

async function mintToken(userId: string, label: string): Promise<string> {
  const { token } = await createMcpToken(db, { userId, label, createdBy: adminId });
  return token;
}

describe("MCP analyst read-only API", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 2 });
    adminId = (await createTestUser({
      databaseUrl: url,
      email: "mcp-admin@example.test",
      fullName: "MCP Admin",
      role: "admin",
      password: PASSWORD,
    })).id;
    directorId = (await createTestUser({
      databaseUrl: url,
      email: "mcp-director@example.test",
      fullName: "MCP Director",
      role: "director",
      password: PASSWORD,
    })).id;
    managerId = (await createTestUser({
      databaseUrl: url,
      email: "mcp-manager@example.test",
      fullName: "MCP Manager",
      role: "manager",
      password: PASSWORD,
    })).id;
    adminToken = await mintToken(adminId, "admin-analyst");
    directorToken = await mintToken(directorId, "director-analyst");
    const revoked = await createMcpToken(db, { userId: adminId, label: "revoked", createdBy: adminId });
    await revokeMcpToken(db, revoked.tokenId);
    revokedToken = revoked.token;
    const { createApp } = await import("../../src/server");
    app = createApp();
    resetMcpRateLimitForTests();
  });

  after(async () => {
    await db?.end();
    await closePool();
  });

  it("returns 401 without token, for bad, revoked tokens", async () => {
    assert.equal((await rpc("", "tools/list")).status, 401);
    assert.equal((await rpc("Bearer mcp_invalid", "tools/list")).status, 401);
    assert.equal((await rpc(`Bearer ${revokedToken}`, "tools/list")).status, 401);
  });

  it("returns 403 for disabled token user", async () => {
    const token = await mintToken(managerId, "manager-stage2-blocked");
    await db.query(`UPDATE users SET status = 'disabled' WHERE id = $1::uuid`, [managerId]);
    assert.equal((await rpc(`Bearer ${token}`, "tools/list")).status, 403);
    await db.query(`UPDATE users SET status = 'active' WHERE id = $1::uuid`, [managerId]);
  });

  it("lists tools for admin and director", async () => {
    for (const auth of [`Bearer ${adminToken}`, `Bearer ${directorToken}`]) {
      const r = await rpc(auth, "tools/list");
      assert.equal(r.status, 200);
      const names = (r.body.result.tools as Array<{ name: string }>).map((t) => t.name);
      assert.ok(names.includes("clients_search"));
      assert.ok(names.includes("scope_summary"));
    }
  });

  it("scope_summary succeeds for director", async () => {
    const r = await rpc(`Bearer ${directorToken}`, "tools/call", {
      name: "scope_summary",
      arguments: {},
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.result.isError, undefined);
  });

  it("manager token tools are empty or forbidden at call time", async () => {
    const token = await mintToken(managerId, "manager-deny");
    const list = await rpc(`Bearer ${token}`, "tools/list");
    assert.equal(list.status, 200);
    assert.equal((list.body.result.tools as unknown[]).length, 0);
    const call = await rpc(`Bearer ${token}`, "tools/call", {
      name: "clients_search",
      arguments: { query: "test" },
    });
    assert.equal(call.status, 200);
    assert.equal(call.body.result.isError, true);
  });

  it("writes audit without Authorization header value", async () => {
    await rpc(`Bearer ${adminToken}`, "initialize");
    const audit = await db.query(
      `SELECT token_label, tool_name, status_code, details::text
         FROM mcp_audit_log
        WHERE tool_name = 'initialize'
        ORDER BY id DESC LIMIT 1`,
    );
    const row = audit.rows[0];
    assert.equal(row.tool_name, "initialize");
    assert.equal(row.status_code, 200);
    assert.equal(String(row.details).includes(adminToken), false);
  });

  it("enforces rate limit", async () => {
    resetMcpRateLimitForTests();
    const { token } = await createMcpToken(db, {
      userId: adminId,
      label: "rate-limit",
      createdBy: adminId,
    });
    let lastStatus = 200;
    for (let i = 0; i < 61; i += 1) {
      const r = await rpc(`Bearer ${token}`, "ping", {}, i + 10);
      lastStatus = r.status;
    }
    assert.equal(lastStatus, 429);
  });
});