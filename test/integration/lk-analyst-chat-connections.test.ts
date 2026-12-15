import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import request from "supertest";
import { resolveMigrationsDir } from "../../src/db/migrate-runner";
import { closePool, resetPoolForTests } from "../../src/db/pool";
import { loadActiveLkAnalystChatConnection } from "../../src/lk-analyst-chat/connection-store";
import { setLkAnalystChatProviderForTests } from "../../src/lk-analyst-chat/provider";
import {
  createTestUser,
  getIntegrationDatabaseUrl,
  prepareDatabase,
  setIntegrationEnv,
} from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "SyntheticOnlyPassword123!";
const SECRET = "synthetic-lk-chat-secret-integration";

let db: Pool;
let app: ReturnType<typeof import("../../src/server").createApp>;
let mockServer: http.Server;
let mockApiUrl = "";

function authHeaders(cookie?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Origin: ORIGIN,
    "Content-Type": "application/json",
  };
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post("/api/auth/login").set(authHeaders()).send({ email, password: PASSWORD });
  assert.equal(res.status, 200);
  return res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

function openAiToolSse(): string {
  return [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"scope_summary","arguments":"{}"}}]}}]}',
    "",
    'data: {"choices":[{"finish_reason":"tool_calls"}]}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
}

describe("LK analyst chat connections", { concurrency: false }, () => {
  before(async () => {
    mockServer = http.createServer((req, res) => {
      if (req.method === "POST") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(openAiToolSse());
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => {
        const addr = mockServer.address();
        assert.ok(addr && typeof addr === "object");
        mockApiUrl = `http://127.0.0.1:${addr.port}/v1/chat/completions`;
        resolve();
      });
    });

    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    process.env.LK_ANALYST_CHAT_ENABLED = "true";
    process.env.LK_ANALYST_CHAT_SECRET_KEY = SECRET;
    process.env.LK_ANALYST_CHAT_API_URL = mockApiUrl;
    process.env.LK_ANALYST_CHAT_API_KEY = "fallback-env-key-0123456789";
    process.env.LK_ANALYST_CHAT_MODEL = "gpt-test";
    await prepareDatabase(url);
    await resetPoolForTests();
    setLkAnalystChatProviderForTests(null);
    db = new Pool({ connectionString: url, max: 2 });
    await createTestUser({
      databaseUrl: url,
      email: "lk-conn-admin@example.test",
      fullName: "Admin",
      role: "admin",
      password: PASSWORD,
    });
    await createTestUser({
      databaseUrl: url,
      email: "lk-conn-director@example.test",
      fullName: "Director",
      role: "director",
      password: PASSWORD,
    });

    const { createApp } = await import("../../src/server");
    app = createApp();
  });

  after(async () => {
    setLkAnalystChatProviderForTests(null);
    await new Promise<void>((resolve, reject) => {
      mockServer.close((err) => (err ? reject(err) : resolve()));
    });
    delete process.env.LK_ANALYST_CHAT_SECRET_KEY;
    delete process.env.LK_ANALYST_CHAT_ENABLED;
    await db?.end();
    await closePool();
  });

  it("returns 403 for director on connection API", async () => {
    const cookie = await login("lk-conn-director@example.test");
    const res = await request(app).get("/api/lk-analyst-chat/connections").set(authHeaders(cookie));
    assert.equal(res.status, 403);
  });

  it("saves after verify and activates one connection", async () => {
    const cookie = await login("lk-conn-admin@example.test");
    const save = await request(app)
      .post("/api/lk-analyst-chat/connections/save")
      .set(authHeaders(cookie))
      .send({
        type: "openai_compatible",
        label: "Тест API",
        apiUrl: mockApiUrl,
        model: "gpt-test",
        apiKey: "synthetic-test-key-32chars-min",
      });
    assert.equal(save.status, 200);
    const id = save.body.connection.id as string;
    assert.match(save.body.connection.keyMask, /••••/);
    const stored = await db.query<{ api_key_encrypted: string }>(
      "SELECT api_key_encrypted FROM lk_analyst_chat_connection WHERE id = $1::uuid",
      [id],
    );
    assert.equal(stored.rows[0]!.api_key_encrypted.includes("synthetic-test-key-32chars-min"), false);

    const activate = await request(app)
      .post(`/api/lk-analyst-chat/connections/${id}/activate`)
      .set(authHeaders(cookie))
      .send({});
    assert.equal(activate.status, 200);
    assert.equal(activate.body.connection.isActive, true);

    const active = await loadActiveLkAnalystChatConnection(db);
    assert.equal(active?.connectionId, id);

    const audit = await db.query(
      `SELECT tool_name FROM mcp_audit_log WHERE tool_name LIKE 'lk_chat_connection_%' ORDER BY id DESC LIMIT 5`,
    );
    assert.ok(audit.rows.some((r) => r.tool_name === "lk_chat_connection_save"));
    assert.ok(audit.rows.some((r) => r.tool_name === "lk_chat_connection_activate"));
  });

  it("rolls back migration 095", async () => {
    const downSql = fs.readFileSync(
      path.join(resolveMigrationsDir(), "095_lk_analyst_chat_connection.down.sql"),
      "utf8",
    );
    await db.query(downSql);
    const reg = await db.query<{ rel: string | null }>(
      "SELECT to_regclass('public.lk_analyst_chat_connection') AS rel",
    );
    assert.equal(reg.rows[0]?.rel, null);
  });
});