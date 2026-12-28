import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { closePool, getPool, resetPoolForTests } from "../../src/db/pool";
import {
  attemptAgentChatDelivery,
  setAgentChatWebhookFetchForTests,
} from "../../src/agent-chat/webhook";
import { AGENT_WEBHOOK_RETRY_MINUTES } from "../../src/ork/config";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { connectAgentBody } from "../helpers/agent-chat-connect-body";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const ORK_KEY = "ork-agent-api-key-32-chars-minimum-xx";
const KB_KEY = "kb-agent-api-key-32-chars-minimum-xx";
const ORK_HOOK = "http://127.0.0.1:9/ork-agent-chat-hook";
const KB_HOOK = "http://127.0.0.1:9/kb-agent-chat-hook";
const ORK_TOKEN = "ork-hook-token-12345678";
const KB_TOKEN = "kb-hook-token-12345678";
const SIGNAL_SECRET = "integration-agent-chat-signal-secret";
const CUSTOM_HOOK = "http://127.0.0.1:9/custom-agent-signal-hook";
const CUSTOM_TOKEN = "custom-signal-token-12345678";

function headers(cookie?: string): Record<string, string> {
  const h: Record<string, string> = { Origin: ORIGIN, "Content-Type": "application/json" };
  if (cookie) h.Cookie = cookie;
  return h;
}

async function loadApp() {
  await resetPoolForTests();
  const { createApp } = await import("../../src/server");
  return createApp();
}

async function login(email: string): Promise<string> {
  const app = await loadApp();
  const res = await request(app).post("/api/auth/login").set(headers()).send({ email, password: PASSWORD });
  assert.equal(res.status, 200);
  return res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

describe("agent chat signal webhook", { concurrency: false }, () => {
  let app: Awaited<ReturnType<typeof loadApp>>;
  let adminCookie = "";
  let managerCookie = "";
  let customAgentId = "";
  let customAgentCode = "";
  let orkHookCalls = 0;

  before(async () => {
    const databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    process.env.LK_ANALYST_CHAT_SECRET_KEY = SIGNAL_SECRET;
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = ORK_KEY;
    process.env.KB_AGENT_API_KEY = KB_KEY;
    process.env.AGENT_WEBHOOK_URL = ORK_HOOK;
    process.env.AGENT_WEBHOOK_TOKEN = ORK_TOKEN;
    process.env.KB_AGENT_WEBHOOK_URL = KB_HOOK;
    process.env.KB_AGENT_WEBHOOK_TOKEN = KB_TOKEN;
    await prepareDatabase(databaseUrl);
    await createTestUser({
      databaseUrl,
      email: "ac-sig-admin@test.local",
      password: PASSWORD,
      fullName: "Админ Сигнал",
      role: "admin",
    });
    await createTestUser({
      databaseUrl,
      email: "ac-sig-mgr@test.local",
      password: PASSWORD,
      fullName: "Менеджер",
      role: "manager",
    });
    adminCookie = await login("ac-sig-admin@test.local");
    managerCookie = await login("ac-sig-mgr@test.local");
    app = await loadApp();

    const created = await request(app)
      .post("/api/admin/agent-chat/agents")
      .set(headers(adminCookie))
      .send(connectAgentBody({ name: "Сигнальный" }));
    assert.equal(created.status, 201);
    customAgentId = created.body.id;
    customAgentCode = created.body.code;
  });

  after(async () => {
    setAgentChatWebhookFetchForTests(undefined);
    await closePool();
  });

  it("manager cannot save signal", async () => {
    const res = await request(app)
      .post(`/api/admin/agent-chat/agents/${customAgentId}/signal`)
      .set(headers(managerCookie))
      .send({ url: CUSTOM_HOOK, token: CUSTOM_TOKEN });
    assert.equal(res.status, 403);
  });

  it("rejects bad URL and requires secret on server", async () => {
    const bad = await request(app)
      .post(`/api/admin/agent-chat/agents/${customAgentId}/signal`)
      .set(headers(adminCookie))
      .send({ url: "https://localhost/x", token: CUSTOM_TOKEN });
    assert.equal(bad.status, 422);

    const prev = process.env.LK_ANALYST_CHAT_SECRET_KEY;
    delete process.env.LK_ANALYST_CHAT_SECRET_KEY;
    await resetPoolForTests();
    app = await loadApp();
    const noSecret = await request(app)
      .post(`/api/admin/agent-chat/agents/${customAgentId}/signal`)
      .set(headers(adminCookie))
      .send({ url: CUSTOM_HOOK, token: CUSTOM_TOKEN });
    assert.equal(noSecret.status, 422);
    assert.match(noSecret.body.error.message, /LK_ANALYST_CHAT_SECRET_KEY/);

    const pool = getPool()!;
    const row = await pool.query<{ url: string | null }>(
      `SELECT signal_webhook_url AS url FROM agent_chat_agents WHERE id = $1::uuid`,
      [customAgentId],
    );
    assert.equal(row.rows[0]?.url, null);

    process.env.LK_ANALYST_CHAT_SECRET_KEY = prev;
    app = await loadApp();
  });

  it("delivers custom agent webhook with retries; ork still uses env", async () => {
    let customCalls = 0;
    setAgentChatWebhookFetchForTests(async (url, init) => {
      const u = String(url);
      if (u.includes("custom-agent-signal")) {
        customCalls += 1;
        if (customCalls < 2) return new Response("nope", { status: 500 });
        assert.equal(init?.headers && (init.headers as Record<string, string>)["X-Pplx-Automation-Webhook-Token"], CUSTOM_TOKEN);
        return new Response("ok", { status: 200 });
      }
      orkHookCalls += 1;
      return new Response("ok", { status: 200 });
    });

    const oldMsg = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: customAgentCode, text: "до сигнала" });
    assert.equal(oldMsg.status, 201);

    const oldDeliveryRow = await getPool()!.query<{ id: string; next: string }>(
      `SELECT id::text, next_attempt_at::text AS next FROM agent_chat_deliveries WHERE message_id = $1`,
      [Number(oldMsg.body.id)],
    );
    assert.ok(oldDeliveryRow.rows[0]);
    await attemptAgentChatDelivery(getPool()!, Number(oldDeliveryRow.rows[0]!.id));
    const oldDelivery = await getPool()!.query<{ next: string }>(
      `SELECT next_attempt_at::text AS next FROM agent_chat_deliveries WHERE message_id = $1`,
      [Number(oldMsg.body.id)],
    );
    assert.equal(oldDelivery.rows[0]?.next?.includes("infinity"), true);

    const save = await request(app)
      .post(`/api/admin/agent-chat/agents/${customAgentId}/signal`)
      .set(headers(adminCookie))
      .send({ url: CUSTOM_HOOK, token: CUSTOM_TOKEN });
    assert.equal(save.status, 200);
    assert.equal(save.body.signal.configured, true);
    assert.ok(!("token" in save.body));

    const msg = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: customAgentCode, text: "после сигнала" });
    const msgId = Number(msg.body.id);
    const delivery = await getPool()!.query<{ id: string }>(
      `SELECT id::text FROM agent_chat_deliveries WHERE message_id = $1`,
      [msgId],
    );
    const deliveryId = Number(delivery.rows[0]!.id);

    await attemptAgentChatDelivery(getPool()!, deliveryId);
    assert.equal(customCalls, 1);
    const stateAfterFail = await request(app).get("/api/admin/agent-chat/state").set(headers(adminCookie));
    const customAfterFail = stateAfterFail.body.agents.find((a: { id: string }) => a.id === customAgentId);
    assert.equal(customAfterFail.signal.last_delivery_ok, false);
    assert.equal(customAfterFail.signal.last_delivery_error, "HTTP_500");

    await getPool()!.query(`UPDATE agent_chat_deliveries SET next_attempt_at = NOW(), locked_until = NULL WHERE id = $1`, [
      deliveryId,
    ]);
    await attemptAgentChatDelivery(getPool()!, deliveryId);
    assert.ok(customCalls >= 2);

    const orkMsg = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: "ork", text: "ork unchanged" });
    await attemptAgentChatDelivery(
      getPool()!,
      Number(
        (
          await getPool()!.query<{ id: string }>(
            `SELECT id::text FROM agent_chat_deliveries WHERE message_id = $1`,
            [Number(orkMsg.body.id)],
          )
        ).rows[0]!.id,
      ),
    );
    // Фоновая доставка могла занять строку раньше явного вызова: дожидаемся её запроса.
    for (let i = 0; i < 200 && orkHookCalls < 1; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.ok(orkHookCalls >= 1);

    const state = await request(app).get("/api/admin/agent-chat/state").set(headers(adminCookie));
    const custom = state.body.agents.find((a: { id: string }) => a.id === customAgentId);
    assert.equal(custom.signal.last_delivery_ok, true);

    const kbId = (
      await getPool()!.query<{ id: string }>(`SELECT id::text FROM agent_chat_agents WHERE code = 'kb' AND deleted_at IS NULL`)
    ).rows[0]!.id;
    const builtinSave = await request(app)
      .post(`/api/admin/agent-chat/agents/${kbId}/signal`)
      .set(headers(adminCookie))
      .send({ url: CUSTOM_HOOK, token: CUSTOM_TOKEN });
    assert.equal(builtinSave.status, 409);

    void AGENT_WEBHOOK_RETRY_MINUTES;
  });

  it("clears last delivery status on save and disable", async () => {
    setAgentChatWebhookFetchForTests(async () => new Response("nope", { status: 500 }));
    const failMsg = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: customAgentCode, text: "ошибка для статуса" });
    const failDeliveryId = Number(
      (
        await getPool()!.query<{ id: string }>(
          `SELECT id::text FROM agent_chat_deliveries WHERE message_id = $1`,
          [Number(failMsg.body.id)],
        )
      ).rows[0]!.id,
    );
    await attemptAgentChatDelivery(getPool()!, failDeliveryId);

    const resave = await request(app)
      .post(`/api/admin/agent-chat/agents/${customAgentId}/signal`)
      .set(headers(adminCookie))
      .send({ url: CUSTOM_HOOK, token: CUSTOM_TOKEN });
    assert.equal(resave.status, 200);
    assert.equal(resave.body.signal.configured, true);
    assert.equal(resave.body.signal.last_delivery_at, null);
    assert.equal(resave.body.signal.last_delivery_ok, null);
    assert.equal(resave.body.signal.last_delivery_error, null);

    const disable = await request(app)
      .post(`/api/admin/agent-chat/agents/${customAgentId}/signal/disable`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(disable.status, 200);
    assert.equal(disable.body.signal.configured, false);
    assert.equal(disable.body.signal.last_delivery_at, null);
    assert.equal(disable.body.signal.last_delivery_ok, null);

    await request(app)
      .post(`/api/admin/agent-chat/agents/${customAgentId}/signal`)
      .set(headers(adminCookie))
      .send({ url: CUSTOM_HOOK, token: CUSTOM_TOKEN });

    await request(app).delete(`/api/admin/agent-chat/agents/${customAgentId}`).set(headers(adminCookie));
    const row = await getPool()!.query<{ url: string | null; enc: string | null }>(
      `SELECT signal_webhook_url AS url, signal_webhook_token_enc AS enc FROM agent_chat_agents WHERE id = $1::uuid`,
      [customAgentId],
    );
    assert.equal(row.rows[0]?.url, null);
    assert.equal(row.rows[0]?.enc, null);
  });
});