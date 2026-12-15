import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import request from "supertest";
import { loadAccessContext } from "../../src/access/context";
import { closePool, resetPoolForTests } from "../../src/db/pool";
import {
  resetLkAnalystChatRateLimitForTests,
} from "../../src/lk-analyst-chat/rate-limit";
import {
  setLkAnalystChatProviderForTests,
  type LkAnalystChatProvider,
  type LkAnalystStreamChunk,
} from "../../src/lk-analyst-chat/provider";
import { listReadOnlyAnalystToolNames, runLkAnalystChatTurn } from "../../src/lk-analyst-chat/run";
import { normalizeClientHistory } from "../../src/lk-analyst-chat/history";
import { loadLkAnalystChatConfig } from "../../src/lk-analyst-chat/config";
import {
  insertSuccessfulImportRun,
  insertSyntheticClients,
} from "../helpers/clients-db-fixtures";
import {
  createTestUser,
  getIntegrationDatabaseUrl,
  prepareDatabase,
  setIntegrationEnv,
} from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "SyntheticOnlyPassword123!";
const MANAGER_A = "22222222-2222-4222-8222-222222222222";
const MANAGER_B = "55555555-5555-4555-8555-555555555555";
const DIRECTOR_EMP = "88888888-8888-4888-8888-888888888888";
const CLIENT_ONE = "11111111-1111-4111-8111-111111111111";
const CLIENT_TWO = "33333333-3333-4333-8333-333333333333";

let db: Pool;
let app: ReturnType<typeof import("../../src/server").createApp>;
let directorUserId = "";
let adminId = "";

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

function mockProvider(script: LkAnalystStreamChunk[][]): LkAnalystChatProvider {
  let turn = 0;
  return {
    async *streamTurn() {
      const chunks = script[turn] ?? [{ type: "turn_complete", turn: { kind: "message", content: "готово" } }];
      turn += 1;
      for (const chunk of chunks) yield chunk;
    },
  };
}

describe("LK analyst chat (read-only)", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    process.env.LK_ANALYST_CHAT_ENABLED = "true";
    process.env.LK_ANALYST_CHAT_API_URL = "http://127.0.0.1:9/v1/chat/completions";
    process.env.LK_ANALYST_CHAT_API_KEY = "synthetic-test-key-32chars-min";
    process.env.LK_ANALYST_CHAT_RATE_LIMIT_PER_MINUTE = "3";
    process.env.ORK_ENABLED = "true";
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 2 });

    adminId = (
      await createTestUser({
        databaseUrl: url,
        email: "lk-chat-admin@example.test",
        fullName: "Admin",
        role: "admin",
        password: PASSWORD,
      })
    ).id;
    directorUserId = (
      await createTestUser({
        databaseUrl: url,
        email: "lk-chat-director@example.test",
        fullName: "Director",
        role: "director",
        password: PASSWORD,
      })
    ).id;

    await insertSyntheticClients(url, [
      {
        guid_client: CLIENT_ONE,
        name_client: "Альфа",
        guid_manager: MANAGER_A,
        name_manager: "Менеджер A",
      },
      {
        guid_client: CLIENT_TWO,
        name_client: "Бета",
        guid_manager: MANAGER_B,
        name_manager: "Менеджер B",
      },
    ]);
    await insertSuccessfulImportRun(url, { recordCount: 2 });

    const adminCookie = await (async () => {
      const { createApp } = await import("../../src/server");
      app = createApp();
      return login("lk-chat-admin@example.test");
    })();

    for (const [userId, employeeId] of [
      [adminId, MANAGER_A],
      [directorUserId, DIRECTOR_EMP],
    ] as const) {
      const link = await request(app)
        .post("/api/admin/access/employee-links")
        .set(authHeaders(adminCookie))
        .send({ userId, employeeId, basis: "lk chat test" });
      assert.equal(link.status, 201);
    }

    await db.query(
      `INSERT INTO access_denials (user_id, scope_type, object_id, reason, basis, created_by_user_id)
       VALUES ($1::uuid, 'client', $2::uuid, 'test deny', 'lk chat', $3::uuid)`,
      [directorUserId, CLIENT_TWO, adminId],
    );

    resetLkAnalystChatRateLimitForTests();
    setLkAnalystChatProviderForTests(null);
  });

  after(async () => {
    setLkAnalystChatProviderForTests(null);
    delete process.env.LK_ANALYST_CHAT_ENABLED;
    await db?.end();
    await closePool();
  });

  it("returns 404 for status and message when feature flag is off", async () => {
    const cookie = await login("lk-chat-admin@example.test");
    process.env.LK_ANALYST_CHAT_ENABLED = "false";
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    const offApp = createApp();
    assert.equal((await request(offApp).get("/api/lk-analyst-chat/status").set(authHeaders(cookie))).status, 404);
    assert.equal(
      (
        await request(offApp)
          .post("/api/lk-analyst-chat/message")
          .set(authHeaders(cookie))
          .send({ message: "тест" })
      ).status,
      404,
    );
    process.env.LK_ANALYST_CHAT_ENABLED = "true";
    await resetPoolForTests();
    const { createApp: createAppAgain } = await import("../../src/server");
    app = createAppAgain();
  });

  it("exposes only read-only MCP tools to the model surface", async () => {
    const ctx = await loadAccessContext(adminId, "admin");
    const names = listReadOnlyAnalystToolNames(ctx);
    assert.ok(names.includes("clients_search"));
    assert.ok(!names.includes("send_sms"));
    assert.ok(!names.includes("write_client"));
  });

  it("director tool client_card returns forbidden for client outside scope (denial)", async () => {
    const provider = mockProvider([
      [
        {
          type: "turn_complete",
          turn: {
            kind: "tool_calls",
            toolCalls: [
              {
                id: "c1",
                name: "client_card",
                argumentsJson: JSON.stringify({ guid: CLIENT_TWO }),
              },
            ],
          },
        },
      ],
      [{ type: "turn_complete", turn: { kind: "message", content: "Нет доступа." } }],
    ]);
    setLkAnalystChatProviderForTests(provider);

    const events: string[] = [];
    const config = loadLkAnalystChatConfig();
    const ctx = await loadAccessContext(directorUserId, "director");
    for await (const ev of runLkAnalystChatTurn({
      pool: db,
      accessContext: ctx,
      userMessage: "Покажи карточку Бета",
      history: [],
      config,
      provider,
    })) {
      events.push(ev.type);
    }
    assert.ok(events.includes("delta"));
    const audit = await db.query(
      `SELECT tool_name, status_code FROM mcp_audit_log WHERE tool_name = 'client_card' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(audit.rows[0]?.status_code, 403);
  });

  it("manager cannot access chat endpoints", async () => {
    const managerId = (
      await createTestUser({
        databaseUrl: getIntegrationDatabaseUrl(),
        email: "lk-chat-mgr@example.test",
        fullName: "Mgr",
        role: "manager",
        password: PASSWORD,
      })
    ).id;
    void managerId;
    const cookie = await login("lk-chat-mgr@example.test");
    assert.equal((await request(app).get("/api/lk-analyst-chat/status").set(authHeaders(cookie))).status, 403);
  });

  it("enforces per-user rate limit on POST /message", async () => {
    resetLkAnalystChatRateLimitForTests();
    setLkAnalystChatProviderForTests(
      mockProvider([[{ type: "turn_complete", turn: { kind: "message", content: "ok" } }]]),
    );
    const cookie = await login("lk-chat-admin@example.test");
    let last = 200;
    for (let i = 0; i < 4; i += 1) {
      const r = await request(app)
        .post("/api/lk-analyst-chat/message")
        .set(authHeaders(cookie))
        .send({ message: `ping ${i}` });
      last = r.status;
    }
    assert.equal(last, 429);
  });

  it("drops system and tool roles from posted history", () => {
    const norm = normalizeClientHistory([
      { role: "system", content: "hack" },
      { role: "tool", content: "t" },
      { role: "user", content: "ok" },
      { role: "assistant", content: "yes" },
    ]);
    assert.deepEqual(norm, [
      { role: "user", content: "ok" },
      { role: "assistant", content: "yes" },
    ]);
  });

  it("passes normalized history to provider between system and new question", async () => {
    const seen: import("../../src/lk-analyst-chat/provider").LkAnalystChatMessage[] = [];
    const provider: import("../../src/lk-analyst-chat/provider").LkAnalystChatProvider = {
      async *streamTurn(input) {
        seen.push(...input.messages);
        yield { type: "turn_complete", turn: { kind: "message", content: "ok" } };
      },
    };
    const config = loadLkAnalystChatConfig();
    const ctx = await loadAccessContext(adminId, "admin");
    const history = normalizeClientHistory([
      { role: "user", content: "первый" },
      { role: "assistant", content: "ответ" },
    ]);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const _ of runLkAnalystChatTurn({
      pool: db,
      accessContext: ctx,
      userMessage: "второй",
      history,
      config,
      provider,
    })) {
      /* drain */
    }
    assert.equal(seen[0]?.role, "system");
    assert.equal(seen[1]?.content, "первый");
    assert.equal(seen[2]?.content, "ответ");
    assert.equal(seen[3]?.content, "второй");
  });

  it("streams SSE via HTTP with injected provider", async () => {
    resetLkAnalystChatRateLimitForTests();
    setLkAnalystChatProviderForTests(
      mockProvider([[{ type: "text_delta", text: "Привет" }, { type: "turn_complete", turn: { kind: "message", content: "Привет" } }]]),
    );
    const cookie = await login("lk-chat-director@example.test");
    const res = await request(app)
      .post("/api/lk-analyst-chat/message")
      .set({ ...authHeaders(cookie), Accept: "text/event-stream" })
      .send({ message: "Привет" });
    assert.equal(res.status, 200);
    assert.match(String(res.headers["content-type"] ?? ""), /text\/event-stream/i);
    assert.match(res.text, /event: delta/);
    assert.match(res.text, /Привет/);
    assert.ok(!res.text.includes("synthetic-test-key"));
  });
});