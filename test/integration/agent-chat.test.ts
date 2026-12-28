import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { closePool, getPool, resetPoolForTests } from "../../src/db/pool";
import { resolveMigrationsDir } from "../../src/db/migrate-runner";
import { formatAgentConnectionStatus } from "../../src/agent-chat/presence";
import { resetAgentChatLastSeenThrottleForTests } from "../../src/agent-chat/last-seen";
import { resetAgentChatRateLimitForTests } from "../../src/agent-chat/rate-limit";
import {
  attemptAgentChatDelivery,
  deliverDueAgentChatDeliveries,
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

function headers(cookie?: string): Record<string, string> {
  const h: Record<string, string> = { Origin: ORIGIN, "Content-Type": "application/json" };
  if (cookie) h.Cookie = cookie;
  return h;
}

function agentHeaders(key: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...extra, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}

async function loadApp() {
  await resetPoolForTests();
  resetAgentChatLastSeenThrottleForTests();
  resetAgentChatRateLimitForTests();
  const { createApp } = await import("../../src/server");
  return createApp();
}

async function login(email: string): Promise<string> {
  const app = await loadApp();
  const res = await request(app).post("/api/auth/login").set(headers()).send({ email, password: PASSWORD });
  assert.equal(res.status, 200);
  return res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

const DELIVERY_POLL_STEP_MS = 50;
const DELIVERY_POLL_TIMEOUT_MS = 2000;

type DeliveryRow = NonNullable<Awaited<ReturnType<typeof deliveryRowForMessage>>>;

async function pollDeliveryRow(
  label: string,
  messageId: number,
  predicate: (row: DeliveryRow) => boolean,
  timeoutMs = DELIVERY_POLL_TIMEOUT_MS,
): Promise<DeliveryRow> {
  const start = Date.now();
  let last: DeliveryRow | null = null;
  while (Date.now() - start < timeoutMs) {
    const row = await deliveryRowForMessage(messageId);
    if (row && predicate(row)) return row;
    last = row;
    await new Promise((r) => setTimeout(r, DELIVERY_POLL_STEP_MS));
  }
  assert.fail(`timeout: ${label} (last status=${last?.status ?? "none"}, attempts=${last?.attempts ?? "?"})`);
}

async function waitForDeliveryStatus(messageId: number, status: string): Promise<DeliveryRow> {
  return pollDeliveryRow(`status === ${status}`, messageId, (row) => row.status === status);
}

async function waitForDeliveryAttempts(messageId: number, minAttempts: number): Promise<DeliveryRow> {
  return pollDeliveryRow(`attempts >= ${minAttempts}`, messageId, (row) => Number(row.attempts) >= minAttempts);
}

async function waitForWebhookPaused(messageId: number, timeoutMs = DELIVERY_POLL_TIMEOUT_MS): Promise<void> {
  await pollDeliveryRow(
    "webhook_paused",
    messageId,
    (row) => row.webhook_paused,
    timeoutMs,
  );
}

async function deliveryRowForMessage(messageId: number) {
  const pool = getPool()!;
  const r = await pool.query<{ id: string; status: string; attempts: string; webhook_paused: boolean }>(
    `SELECT d.id::text, d.status, d.attempts::text,
            (d.next_attempt_at = 'infinity'::timestamptz) AS webhook_paused
       FROM agent_chat_deliveries d WHERE d.message_id = $1 LIMIT 1`,
    [messageId],
  );
  return r.rows[0] ?? null;
}

async function runDeliveryAttempt(deliveryId: number): Promise<void> {
  const pool = getPool()!;
  await pool.query(
    `UPDATE agent_chat_deliveries SET next_attempt_at = NOW(), locked_until = NULL WHERE id = $1`,
    [deliveryId],
  );
  await attemptAgentChatDelivery(pool, deliveryId);
}

async function exhaustWebhookRetries(deliveryId: number, messageId: number): Promise<void> {
  for (let round = 0; round < AGENT_WEBHOOK_RETRY_MINUTES.length + 1; round += 1) {
    await runDeliveryAttempt(deliveryId);
  }
  await waitForWebhookPaused(messageId, DELIVERY_POLL_TIMEOUT_MS * 2);
}

describe("agent chat part 1", { concurrency: false }, () => {
  let app: Awaited<ReturnType<typeof loadApp>>;
  let adminCookie = "";
  let managerCookie = "";

  before(async () => {
    const databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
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
      email: "ac-admin@test.local",
      password: PASSWORD,
      fullName: "Админ Чат",
      role: "admin",
    });
    await createTestUser({
      databaseUrl,
      email: "ac-mgr@test.local",
      password: PASSWORD,
      fullName: "Менеджер",
      role: "manager",
    });
    adminCookie = await login("ac-admin@test.local");
    managerCookie = await login("ac-mgr@test.local");
    app = await loadApp();
  });

  after(async () => {
    setAgentChatWebhookFetchForTests(undefined);
    await closePool();
  });

  it("forbids non-admin", async () => {
    const res = await request(app).get("/api/admin/agent-chat/state").set(headers(managerCookie));
    assert.equal(res.status, 403);
  });

  it("agent auth rejects missing and wrong keys", async () => {
    const noKey = await request(app).get("/api/agent-chat/v1/me");
    assert.equal(noKey.status, 401);
    const bad = await request(app).get("/api/agent-chat/v1/me").set(agentHeaders("wrong-key-xxxxxxxxxxxxxxxxxxxxxxxx"));
    assert.equal(bad.status, 401);
  });

  it("kb agent cannot access ork room and dm", async () => {
    const room = await request(app).get("/api/agent-chat/v1/messages?after_id=0").set(agentHeaders(KB_KEY));
    assert.equal(room.status, 200);
    const post = await request(app)
      .post("/api/agent-chat/v1/messages")
      .set(agentHeaders(KB_KEY))
      .send({ channel: "room", room: "ork", text: "test" });
    assert.equal(post.status, 404);
  });

  it("ork agent gets 422 when posting to archived ork room", async () => {
    const post = await request(app)
      .post("/api/agent-chat/v1/messages")
      .set(agentHeaders(ORK_KEY))
      .send({ channel: "room", room: "ork", text: "в архив" });
    assert.equal(post.status, 422);
    assert.match(post.body.error.message, /удалена/i);
  });

  it("agent gets 422 when posting to ui-deleted group; queued deliveries cleared", async () => {
    const created = await request(app)
      .post("/api/admin/agent-chat/groups")
      .set(headers(adminCookie))
      .send({ name: "На удаление", members: ["ork", "kb"] });
    assert.equal(created.status, 201);
    const code = created.body.code as string;

    const grpMsg = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ room: code, text: "Перед удалением группы" });
    assert.equal(grpMsg.status, 201);

    await request(app)
      .delete(`/api/admin/agent-chat/groups/${created.body.id}`)
      .set(headers(adminCookie));

    const post = await request(app)
      .post("/api/agent-chat/v1/messages")
      .set(agentHeaders(ORK_KEY))
      .send({ channel: "room", room: code, text: "после удаления" });
    assert.equal(post.status, 422);
    assert.match(post.body.error.message, /удалена/i);

    const dmList = await request(app)
      .get("/api/admin/agent-chat/messages?agent=ork")
      .set(headers(adminCookie));
    const gone = dmList.body.items.find((m: { text: string }) => m.text === "Перед удалением группы");
    assert.ok(gone);
    assert.notEqual(gone.delivery_status, "queued");
  });

  it("admin posts to dm and room; validates text", async () => {
    const empty = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: "ork", text: "   " });
    assert.equal(empty.status, 422);
    const long = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: "ork", text: "x".repeat(4001) });
    assert.equal(long.status, 422);

    const dm = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: "ork", text: "Привет, ОРК" });
    assert.equal(dm.status, 201);

    const room = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ room: "general", text: "Всем привет" });
    assert.equal(room.status, 201);

    const proto = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ room: "proto", text: "Архивная группа" });
    assert.equal(proto.status, 422);
    assert.match(proto.body.error.message, /удалена/i);

    const state = await request(app).get("/api/admin/agent-chat/state").set(headers(adminCookie));
    assert.equal(state.status, 200);
    assert.ok(Array.isArray(state.body.groups));
    assert.ok(!state.body.groups.some((g: { code: string }) => g.code === "proto"));
    const general = state.body.groups.find((g: { code: string }) => g.code === "general");
    assert.ok(general);
    assert.equal(general.name, "Все агенты");
  });

  it("webhook delivers on 2xx and stays queued on error", async () => {
    let hookCalls = 0;
    setAgentChatWebhookFetchForTests(async (url, init) => {
      hookCalls += 1;
      return new Response("ok", { status: 200 });
    });

    const created = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: "kb", text: "KB webhook test" });
    assert.equal(created.status, 201);
    const msgId = Number(created.body.id);
    const rowAfterCreate = await deliveryRowForMessage(msgId);
    assert.ok(rowAfterCreate);
    assert.ok(["queued", "delivered"].includes(rowAfterCreate!.status));

    const rowAfterDue = await waitForDeliveryStatus(msgId, "delivered");
    assert.equal(rowAfterDue.status, "delivered");
    assert.ok(hookCalls >= 1);

    const list = await request(app).get("/api/admin/agent-chat/messages?agent=kb").set(headers(adminCookie));
    const lastAdmin = list.body.items.filter((m: { author: { kind: string } }) => m.author.kind === "admin").pop();
    assert.equal(lastAdmin.delivery_status, "delivered");

    setAgentChatWebhookFetchForTests(async () => {
      hookCalls += 1;
      return new Response("fail", { status: 500 });
    });
    const beforeFailCalls = hookCalls;
    const created2 = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: "ork", text: "ORK fail hook" });
    const failMsgId = Number(created2.body.id);
    const afterOne = await waitForDeliveryAttempts(failMsgId, 1);
    assert.equal(afterOne.status, "queued");
    assert.equal(Number(afterOne.attempts) >= 1, true);
    assert.ok(hookCalls > beforeFailCalls);
  });

  it("stops webhook calls after retry exhaustion", async () => {
    let hookCalls = 0;
    setAgentChatWebhookFetchForTests(async () => {
      hookCalls += 1;
      return new Response("fail", { status: 500 });
    });
    const created = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: "kb", text: "retry exhaustion" });
    const row = await deliveryRowForMessage(Number(created.body.id));
    assert.ok(row);
    const deliveryId = Number(row!.id);
    const msgId = Number(created.body.id);
    await exhaustWebhookRetries(deliveryId, msgId);
    const after = await deliveryRowForMessage(msgId);
    assert.equal(after!.status, "queued");
    assert.equal(after!.webhook_paused, true);

    const callsAfterExhaust = hookCalls;
    await deliverDueAgentChatDeliveries(getPool()!);
    await deliverDueAgentChatDeliveries(getPool()!);
    assert.equal(hookCalls, callsAfterExhaust);
  });

  it("agent poll marks delivered; channel fields; read on reply", async () => {
    setAgentChatWebhookFetchForTests(async () => new Response("fail", { status: 500 }));
    const created = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: "ork", text: "Жду ответа" });
    const msgId = Number(created.body.id);

    const polled = await request(app).get("/api/agent-chat/v1/messages?after_id=0").set(agentHeaders(ORK_KEY));
    assert.equal(polled.status, 200);
    const hit = polled.body.items.find((m: { id: string }) => Number(m.id) === msgId);
    assert.ok(hit);
    assert.equal(hit.channel, "dm");
    assert.equal(hit.room, null);

    const roomMsg = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ room: "general", text: "В комнату" });
    const polledRoom = await request(app).get("/api/agent-chat/v1/messages?after_id=0").set(agentHeaders(ORK_KEY));
    const roomHit = polledRoom.body.items.find((m: { id: string }) => Number(m.id) === Number(roomMsg.body.id));
    assert.equal(roomHit.channel, "room");
    assert.equal(roomHit.room, "general");

    const reply = await request(app)
      .post("/api/agent-chat/v1/messages")
      .set(agentHeaders(ORK_KEY))
      .send({ channel: "dm", text: "Отвечаю", needs_reply: true });
    assert.equal(reply.status, 201);

    const adminList = await request(app).get("/api/admin/agent-chat/messages?agent=ork").set(headers(adminCookie));
    const adminMsg = adminList.body.items.find((m: { id: string }) => Number(m.id) === msgId);
    assert.equal(adminMsg.delivery_status, "read");

    const read = await request(app).post(`/api/agent-chat/v1/messages/${msgId}/read`).set(agentHeaders(ORK_KEY)).send({});
    assert.equal(read.status, 200);
  });

  it("idempotency key is scoped per agent", async () => {
    const key = "idem-shared-key";
    const body = { channel: "dm", text: "idem scoped" };
    const orkRes = await request(app)
      .post("/api/agent-chat/v1/messages")
      .set(agentHeaders(ORK_KEY, { "Idempotency-Key": key }))
      .send(body);
    assert.equal(orkRes.status, 201);
    const orkReplay = await request(app)
      .post("/api/agent-chat/v1/messages")
      .set(agentHeaders(ORK_KEY, { "Idempotency-Key": key }))
      .send(body);
    assert.equal(orkReplay.headers["idempotent-replayed"], "true");
    assert.equal(orkReplay.body.id, orkRes.body.id);

    const kbRes = await request(app)
      .post("/api/agent-chat/v1/messages")
      .set(agentHeaders(KB_KEY, { "Idempotency-Key": key }))
      .send(body);
    assert.equal(kbRes.status, 201);
    assert.notEqual(kbRes.body.id, orkRes.body.id);
    assert.notEqual(kbRes.headers["idempotent-replayed"], "true");
  });

  it("cowork executor skips ork webhook without retry loop", async () => {
    const pool = getPool()!;
    await pool.query(`UPDATE ork_settings SET executor = 'cowork' WHERE id = 1`);
    let hookCalls = 0;
    setAgentChatWebhookFetchForTests(async (url) => {
      hookCalls += 1;
      return new Response("ok", { status: 200 });
    });
    const created = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ agent: "ork", text: "cowork queue" });
    const msgId = Number(created.body.id);
    await waitForWebhookPaused(msgId);
    assert.equal(hookCalls, 0);
    const after = await deliveryRowForMessage(msgId);
    assert.ok(after);
    assert.equal(after!.webhook_paused, true);
    const polled = await request(app).get("/api/agent-chat/v1/messages?after_id=0").set(agentHeaders(ORK_KEY));
    assert.ok(polled.body.items.some((m: { text: string }) => m.text === "cowork queue"));
    await pool.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
  });

  it("agent room message does not enqueue webhook deliveries", async () => {
    const pool = getPool()!;
    let hookCalls = 0;
    setAgentChatWebhookFetchForTests(async () => {
      hookCalls += 1;
      return new Response("ok", { status: 200 });
    });
    const posted = await request(app)
      .post("/api/agent-chat/v1/messages")
      .set(agentHeaders(ORK_KEY))
      .send({ channel: "room", room: "general", text: "от агента в общее" });
    assert.equal(posted.status, 201);
    const deliveries = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM agent_chat_deliveries WHERE message_id = $1`,
      [Number(posted.body.id)],
    );
    assert.equal(deliveries.rows[0]!.c, "0");
    await deliverDueAgentChatDeliveries(pool);
    assert.equal(hookCalls, 0);
  });

  it("admin unread counts and last_seen via ork api", async () => {
    resetAgentChatLastSeenThrottleForTests();
    const me = await request(app).get("/api/ork/v1/executor").set(agentHeaders(ORK_KEY));
    assert.equal(me.status, 200);
    const state1 = await request(app).get("/api/admin/agent-chat/state").set(headers(adminCookie));
    const ork = state1.body.agents.find((a: { code: string }) => a.code === "ork");
    assert.equal(ork.connection, "в сети");

    const pool = getPool()!;
    await pool.query(`UPDATE agent_chat_agents SET last_seen_at = NOW() - INTERVAL '2 hours' WHERE code = 'kb'`);
    const state2 = await request(app).get("/api/admin/agent-chat/state").set(headers(adminCookie));
    const kb = state2.body.agents.find((a: { code: string }) => a.code === "kb");
    assert.match(kb.connection, /час/);

    const withReply = state2.body.agents.find((a: { code: string }) => a.code === "ork");
    assert.ok(typeof withReply.unread === "number");
    void formatAgentConnectionStatus;
  });

  it("custom agent key, group CRUD, dm shows group posts", async () => {
    const noOrigin = await request(app)
      .post("/api/admin/agent-chat/agents")
      .set({ Cookie: adminCookie, "Content-Type": "application/json" })
      .send(connectAgentBody({ name: "Склад" }));
    assert.equal(noOrigin.status, 403);

    const created = await request(app)
      .post("/api/admin/agent-chat/agents")
      .set(headers(adminCookie))
      .send(connectAgentBody({ name: "Склад" }));
    assert.equal(created.status, 201);
    const customKey = created.body.api_key as string;
    assert.ok(customKey.length > 20);

    const dup = await request(app)
      .post("/api/admin/agent-chat/agents")
      .set(headers(adminCookie))
      .send(connectAgentBody({ name: "склад" }));
    assert.equal(dup.status, 422);

    const me = await request(app).get("/api/agent-chat/v1/me").set(agentHeaders(customKey));
    assert.equal(me.status, 200);
    assert.equal(me.body.code, created.body.code);

    const regroup = await request(app)
      .post("/api/admin/agent-chat/groups")
      .set(headers(adminCookie))
      .send({ name: "Склад и ОРК", members: ["ork", created.body.code] });
    assert.equal(regroup.status, 201);

    const emptyGroup = await request(app)
      .post("/api/admin/agent-chat/groups")
      .set(headers(adminCookie))
      .send({ name: "Пустая", members: [] });
    assert.equal(emptyGroup.status, 422);

    const grpMsg = await request(app)
      .post("/api/admin/agent-chat/messages")
      .set(headers(adminCookie))
      .send({ room: regroup.body.code, text: "Всем в складской" });
    assert.equal(grpMsg.status, 201);

    const dmList = await request(app)
      .get("/api/admin/agent-chat/messages?agent=" + encodeURIComponent(created.body.code))
      .set(headers(adminCookie));
    assert.ok(dmList.body.items.some((m: { group_name?: string }) => m.group_name === "Склад и ОРК"));

    const grpList = await request(app)
      .get("/api/admin/agent-chat/messages?room=" + encodeURIComponent(regroup.body.code))
      .set(headers(adminCookie));
    const mine = grpList.body.items.filter((m: { author: { kind: string } }) => m.author.kind === "admin").pop();
    assert.ok(mine.group_delivery);
    assert.equal(mine.group_delivery.total, 2);

    const rekey = await request(app)
      .post(`/api/admin/agent-chat/agents/${created.body.id}/key`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(rekey.status, 200);
    const newKey = rekey.body.api_key as string;
    const oldAuth = await request(app).get("/api/agent-chat/v1/me").set(agentHeaders(customKey));
    assert.equal(oldAuth.status, 401);
    const newAuth = await request(app).get("/api/agent-chat/v1/me").set(agentHeaders(newKey));
    assert.equal(newAuth.status, 200);

    const pool = getPool()!;
    const orkRow = await pool.query<{ id: string }>(`SELECT id::text FROM agent_chat_agents WHERE code = 'ork' AND deleted_at IS NULL`);
    const delBuiltin = await request(app)
      .delete(`/api/admin/agent-chat/agents/${orkRow.rows[0]!.id}`)
      .set(headers(adminCookie));
    assert.equal(delBuiltin.status, 409);

    await request(app)
      .delete(`/api/admin/agent-chat/agents/${created.body.id}`)
      .set(headers(adminCookie));
    const afterDel = await request(app).get("/api/agent-chat/v1/me").set(agentHeaders(newKey));
    assert.equal(afterDel.status, 401);
  });

  it("rolls back migrations 111 and 110", async () => {
    const dir = resolveMigrationsDir();
    const pool = getPool()!;
    await pool.query(fs.readFileSync(path.join(dir, "111_agent_chat_groups.down.sql"), "utf8"));
    const downSql = fs.readFileSync(path.join(dir, "110_agent_chat.down.sql"), "utf8");
    await pool.query(downSql);
    const reg = await pool.query<{ rel: string | null }>("SELECT to_regclass('public.agent_chat_agents') AS rel");
    assert.equal(reg.rows[0]?.rel, null);
    await prepareDatabase(getIntegrationDatabaseUrl());
    app = await loadApp();
  });
});