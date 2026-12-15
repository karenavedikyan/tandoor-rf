import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import { closePool, resetPoolForTests } from "../../src/db/pool";
import { createMcpToken } from "../../src/mcp/tokens";
import { resetMcpRateLimitForTests } from "../../src/mcp/rate-limit";
import { resetMcpProtocolStateForTests } from "../../src/mcp/protocol";
import { setMcpToolThrowForTests } from "../../src/mcp/tools/execute";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const PASSWORD = "SyntheticOnlyPassword123!";

describe("MCP tools/call internal errors", { concurrency: false }, () => {
  let db: Pool;
  let app: Awaited<ReturnType<typeof import("../../src/server").createApp>>;
  let adminToken = "";

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 2 });
    const admin = await createTestUser({
      databaseUrl: url,
      email: "mcp-tool-err@example.test",
      fullName: "MCP Tool Err",
      role: "admin",
      password: PASSWORD,
    });
    adminToken = (await createMcpToken(db, { userId: admin.id, label: "err-test", createdBy: admin.id })).token;
    const { createApp } = await import("../../src/server");
    app = createApp();
    resetMcpRateLimitForTests();
    resetMcpProtocolStateForTests();
  });

  after(async () => {
    setMcpToolThrowForTests(null);
    await db?.end();
    await closePool();
  });

  it("returns JSON-RPC isError instead of HTTP 503", async () => {
    setMcpToolThrowForTests(new Error("LEAK_ME_INTERNAL"));
    const r = await request(app)
      .post("/api/mcp")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "scope_summary", arguments: {} } });
    setMcpToolThrowForTests(null);
    assert.equal(r.status, 200);
    assert.equal(r.body.result.isError, true);
    assert.equal(r.body.result.structuredContent?.message, "Не удалось выполнить инструмент.");
    assert.equal(JSON.stringify(r.body).includes("LEAK_ME_INTERNAL"), false);

    const audit = await db.query<{ status_code: number }>(
      `SELECT status_code FROM mcp_audit_log WHERE tool_name = 'scope_summary' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(audit.rows[0]?.status_code, 500);
  });
});