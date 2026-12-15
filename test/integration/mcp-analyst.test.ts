import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import request from "supertest";
import { closePool, resetPoolForTests } from "../../src/db/pool";
import { createMcpToken, revokeMcpToken } from "../../src/mcp/tokens";
import { resetMcpRateLimitForTests } from "../../src/mcp/rate-limit";
import { resetMcpProtocolStateForTests } from "../../src/mcp/protocol";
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

function rpc(
  auth: string,
  method: string,
  params?: unknown,
  id = 1,
  extraHeaders: Record<string, string> = {},
) {
  let req = request(app).post("/api/mcp").set("Authorization", auth);
  for (const [key, value] of Object.entries(extraHeaders)) {
    req = req.set(key, value);
  }
  return req.send({ jsonrpc: "2.0", id, method, params });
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
    resetMcpProtocolStateForTests();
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

  it("returns 401 with WWW-Authenticate Bearer realm", async () => {
    const r = await rpc("", "tools/list");
    assert.equal(r.status, 401);
    assert.match(String(r.headers["www-authenticate"] ?? ""), /Bearer realm="mcp"/i);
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
    await rpc(`Bearer ${adminToken}`, "initialize", { protocolVersion: "2025-03-26" });
    const audit = await db.query(
      `SELECT token_label, tool_name, status_code, details
         FROM mcp_audit_log
        WHERE tool_name = 'initialize'
        ORDER BY id DESC LIMIT 1`,
    );
    const row = audit.rows[0];
    assert.equal(row.tool_name, "initialize");
    assert.equal(row.status_code, 200);
    const details = row.details as { jsonRpcMethod?: string; protocolVersion?: string };
    assert.equal(details.jsonRpcMethod, "initialize");
    assert.equal(details.protocolVersion, "2025-03-26");
    assert.equal(JSON.stringify(row.details).includes(adminToken), false);
  });

  it("negotiates initialize protocolVersion with client", async () => {
    for (const version of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const) {
      const r = await rpc(`Bearer ${adminToken}`, "initialize", { protocolVersion: version }, 100 + version.length);
      assert.equal(r.status, 200);
      assert.equal(r.body.result.protocolVersion, version);
      assert.ok(r.body.result.capabilities?.tools !== undefined);
      assert.equal(r.body.result.serverInfo.name, "tandoor-lk-analyst");
      assert.ok(typeof r.body.result.serverInfo.version === "string");
    }
  });

  it("responds with SSE when Accept is only text/event-stream", async () => {
    const r = await rpc(`Bearer ${adminToken}`, "ping", {}, 77, {
      Accept: "text/event-stream",
    });
    assert.equal(r.status, 200);
    assert.match(String(r.headers["content-type"] ?? ""), /text\/event-stream/i);
    assert.match(r.text, /event: message/);
    assert.match(r.text, /"result":\{\}/);
  });

  it("returns 202 for notifications and client JSON-RPC responses", async () => {
    const note = await request(app)
      .post("/api/mcp")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(note.status, 202);
    assert.equal(note.text, "");

    const clientResp = await request(app)
      .post("/api/mcp")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ jsonrpc: "2.0", id: 9, result: {} });
    assert.equal(clientResp.status, 202);
  });

  it("supports JSON-RPC batch arrays", async () => {
    const r = await request(app)
      .post("/api/mcp")
      .set("Authorization", `Bearer ${adminToken}`)
      .send([
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", id: 2, method: "prompts/list" },
      ]);
    assert.equal(r.status, 200);
    assert.equal(Array.isArray(r.body), true);
    assert.equal(r.body.length, 2);
  });

  it("GET and DELETE return 405 with Allow POST", async () => {
    const getR = await request(app).get("/api/mcp");
    assert.equal(getR.status, 405);
    assert.match(String(getR.headers.allow ?? ""), /POST/);

    const delR = await request(app).delete("/api/mcp");
    assert.equal(delR.status, 405);
    assert.match(String(delR.headers.allow ?? ""), /POST/);
  });

  it("OPTIONS allows POST", async () => {
    const r = await request(app).options("/api/mcp");
    assert.equal(r.status, 204);
    assert.match(String(r.headers.allow ?? ""), /POST/);
  });

  it("returns JSON-RPC -32601 for unknown methods", async () => {
    const r = await rpc(`Bearer ${adminToken}`, "experimental/unknown");
    assert.equal(r.status, 200);
    assert.equal(r.body.error?.code, -32601);
  });

  it("accepts unknown MCP-Protocol-Version header without 400 after initialize", async () => {
    await rpc(`Bearer ${adminToken}`, "initialize", { protocolVersion: "2025-11-25" }, 501);
    const r = await rpc(`Bearer ${adminToken}`, "tools/list", {}, 502, {
      "MCP-Protocol-Version": "2099-12-31",
    });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.result.tools));
    for (const tool of r.body.result.tools as Array<{ inputSchema?: { type?: string } }>) {
      assert.equal(tool.inputSchema?.type, "object");
    }
  });

  it("tools/call returns content and structuredContent", async () => {
    const r = await rpc(`Bearer ${directorToken}`, "tools/call", { name: "scope_summary", arguments: {} });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.result.content));
    assert.equal(r.body.result.content[0]?.type, "text");
    assert.ok(r.body.result.structuredContent && typeof r.body.result.structuredContent === "object");
  });

  it("lists empty resources and prompts", async () => {
    const resources = await rpc(`Bearer ${adminToken}`, "resources/list");
    assert.deepEqual(resources.body.result.resources, []);
    const prompts = await rpc(`Bearer ${adminToken}`, "prompts/list");
    assert.deepEqual(prompts.body.result.prompts, []);
  });

  it("official MCP SDK client connects over Streamable HTTP", async () => {
    const server = await new Promise<import("node:http").Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    try {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { StreamableHTTPClientTransport } = await import(
        "@modelcontextprotocol/sdk/client/streamableHttp.js"
      );
      const transport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${addr.port}/api/mcp`),
        {
          requestInit: {
            headers: { Authorization: `Bearer ${adminToken}` },
          },
        },
      );
      const client = new Client({ name: "mcp-integration-test", version: "1.0.0" });
      await client.connect(transport);
      const listed = await client.listTools();
      assert.ok(listed.tools.some((t) => t.name === "scope_summary"));
      await client.close();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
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