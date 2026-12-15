import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import request from "supertest";
import { closePool, resetPoolForTests } from "../../src/db/pool";
import { resetLkAnalystEvoDialogForTests } from "../../src/lk-analyst-chat/evo-dialog";
import { resetLkAnalystChatRateLimitForTests } from "../../src/lk-analyst-chat/rate-limit";
import { setLkAnalystChatProviderForTests } from "../../src/lk-analyst-chat/provider";
import {
  createTestUser,
  getIntegrationDatabaseUrl,
  prepareDatabase,
  setIntegrationEnv,
} from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "SyntheticOnlyPassword123!";
const EVO_KEY = "evo_agent_synthetic_integration_test_key";

let db: Pool;
let app: ReturnType<typeof import("../../src/server").createApp>;
let evoServer: http.Server;
let evoBaseUrl = "";
let lastEvoBody: Record<string, unknown> | null = null;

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

function collectSseDeltaText(sseBody: string): string {
  let text = "";
  for (const block of sseBody.split("\n\n")) {
    let eventName = "";
    let dataLine = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      if (line.startsWith("data:")) dataLine = line.slice(5).trim();
    }
    if (eventName !== "delta" || !dataLine) continue;
    try {
      const data = JSON.parse(dataLine) as { text?: string };
      if (typeof data.text === "string") text += data.text;
    } catch {
      /* ignore */
    }
  }
  return text;
}

describe("LK analyst chat Evo provider", { concurrency: false }, () => {
  before(async () => {
    evoServer = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk.toString("utf8");
        });
        req.on("end", () => {
          lastEvoBody = JSON.parse(body) as Record<string, unknown>;
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.write(
            'event: generation.started\ndata: {"generation_id":"gen-1","dialog_id":"dialog-evo-1","message_id":"msg-1"}\n\n',
          );
          res.write('event: answer.delta\ndata: {"text":"Ответ "}\n\n');
          res.write('event: tool.called\ndata: {"tool":"clients_search","input":{},"output":"{}"}\n\n');
          res.write('event: answer.delta\ndata: {"text":"Evo"}\n\n');
          res.write(
            'event: generation.finished\ndata: {"dialog_id":"dialog-evo-1","message_id":"msg-1"}\n\n',
          );
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      evoServer.listen(0, "127.0.0.1", () => {
        const addr = evoServer.address();
        assert.ok(addr && typeof addr === "object");
        evoBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    process.env.LK_ANALYST_CHAT_ENABLED = "true";
    process.env.LK_ANALYST_CHAT_PROVIDER = "evo";
    process.env.LK_ANALYST_CHAT_EVO_API_URL = evoBaseUrl;
    process.env.LK_ANALYST_CHAT_EVO_API_KEY = EVO_KEY;
    process.env.LK_ANALYST_CHAT_RATE_LIMIT_PER_MINUTE = "30";
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 2 });

    await createTestUser({
      databaseUrl: url,
      email: "lk-chat-evo-admin@example.test",
      fullName: "Evo Admin",
      role: "admin",
      password: PASSWORD,
    });

    const { createApp } = await import("../../src/server");
    app = createApp();
    resetLkAnalystChatRateLimitForTests();
    resetLkAnalystEvoDialogForTests();
    setLkAnalystChatProviderForTests(null);
  });

  after(async () => {
    setLkAnalystChatProviderForTests(null);
    await new Promise<void>((resolve) => evoServer.close(() => resolve()));
    delete process.env.LK_ANALYST_CHAT_PROVIDER;
    delete process.env.LK_ANALYST_CHAT_EVO_API_URL;
    delete process.env.LK_ANALYST_CHAT_EVO_API_KEY;
    delete process.env.LK_ANALYST_CHAT_ENABLED;
    await db?.end();
    await closePool();
  });

  it("streams mocked Evo SSE and persists dialog_id between turns", async () => {
    const cookie = await login("lk-chat-evo-admin@example.test");

    const first = await request(app)
      .post("/api/lk-analyst-chat/message")
      .set({ ...authHeaders(cookie), Accept: "text/event-stream" })
      .send({ message: "Вопрос один", history: [] });
    assert.equal(first.status, 200);
    assert.equal(collectSseDeltaText(first.text), "Ответ Evo");
    assert.match(first.text, /Поиск клиентов/);
    assert.ok(!first.text.includes(EVO_KEY));
    assert.equal(lastEvoBody?.user_id && typeof lastEvoBody.user_id === "string", true);
    assert.equal(lastEvoBody?.dialog_id, undefined);

    const second = await request(app)
      .post("/api/lk-analyst-chat/message")
      .set({ ...authHeaders(cookie), Accept: "text/event-stream" })
      .send({
        message: "Вопрос два",
        history: [{ role: "user", content: "Вопрос один" }, { role: "assistant", content: "Ответ Evo" }],
      });
    assert.equal(second.status, 200);
    assert.equal(lastEvoBody?.dialog_id, "dialog-evo-1");

    const audit = await db.query(
      `SELECT tool_name, details FROM mcp_audit_log WHERE tool_name = 'lk_chat_turn' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(audit.rows[0]?.tool_name, "lk_chat_turn");
    const details = audit.rows[0]?.details as { provider?: string; toolsCalled?: string[] };
    assert.equal(details.provider, "evo");
    assert.deepEqual(details.toolsCalled, ["clients_search"]);
  });
});