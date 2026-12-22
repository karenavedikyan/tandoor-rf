import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { closePool, getPool, resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { openAdminTask } from "../../src/admin-tasks/service";
import { setTanbotMaxMessageApiForTests, type TanbotMaxMessageApi } from "../../src/ork/messenger/tanbot-message-api";
import { processTanbotMaxNotificationOutbox } from "../../src/tanbot-max/outbox-worker";
import { loadTanbotMaxStage2Config } from "../../src/tanbot-max/stage2-config";
import { loadOrkConfig } from "../../src/ork/config";
import { setOrkB24TransportForTests } from "../../src/ork/b24-events/b24-read";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { handleAdminTaskTelegramCallback } from "../../src/admin-tasks/messenger/handlers";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const TANBOT_MAX_SECRET = "test-max-webhook-secret-min-16";

type MaxCall = { kind: "send" | "edit" | "answer"; userId?: string; messageId?: string; text: string; buttons?: unknown };
const maxCalls: MaxCall[] = [];
let midSeq = 0;

const mockMax: TanbotMaxMessageApi = {
  async sendMessage({ userId, text, buttons }) {
    midSeq += 1;
    maxCalls.push({ kind: "send", userId: userId.toString(), messageId: `mid.${midSeq}`, text, buttons });
    return { ok: true, messageId: `mid.${midSeq}`, chatId: userId };
  },
  async editMessage({ messageId, text, buttons }) {
    maxCalls.push({ kind: "edit", messageId, text, buttons });
    return { ok: true };
  },
  async answerCallback({ notification }) {
    maxCalls.push({ kind: "answer", text: notification });
    return { ok: true };
  },
};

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

function maxUpdate(body: Record<string, unknown>) {
  return request(app).post("/api/tanbot-max/webhook").set({ "Content-Type": "application/json", "x-max-bot-api-secret": TANBOT_MAX_SECRET }).send(body);
}

function callback(maxUserId: number, payload: string, callbackId: string) {
  return maxUpdate({
    update_type: "message_callback",
    timestamp: Date.now(),
    callback: { callback_id: callbackId, payload, user: { user_id: maxUserId } },
    message: { recipient: { chat_id: maxUserId, chat_type: "dialog" } },
  });
}

async function flushAdminMaxOutbox() {
  const db = getPool()!;
  const loaded = loadTanbotMaxStage2Config();
  if (!loaded.ok) throw new Error(loaded.message);
  const transport = async (input: { userId: bigint; text: string; inlineButtons?: unknown }) => {
    const sent = await mockMax.sendMessage({ userId: input.userId, text: input.text, buttons: input.inlineButtons as never });
    return sent.ok
      ? { ok: true as const, result: { message: { body: { mid: sent.messageId } } } }
      : { ok: false as const, code: "ERR", message: "fail", retryable: false };
  };
  await processTanbotMaxNotificationOutbox(db, loaded.config, transport as never, { deliveryEnabled: true, limit: 50 });
}

let app: Awaited<ReturnType<typeof loadApp>>;
let adminCookie = "";
let managerCookie = "";
let adminId = "";
let managerId = "";

describe("admin tasks messenger buttons", { concurrency: false }, () => {
  before(async () => {
    maxCalls.length = 0;
    const databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    process.env.ORK_MESSENGER_DELIVERY_ENABLED = "true";
    loadOrkConfig();
    await prepareDatabase(databaseUrl);
    setTanbotMaxMessageApiForTests(mockMax);
    adminId = (
      await createTestUser({
        databaseUrl,
        email: "atm-admin@test.local",
        password: PASSWORD,
        fullName: "Админ мессенджер",
        role: "admin",
      })
    ).id;
    managerId = (
      await createTestUser({
        databaseUrl,
        email: "atm-mgr@test.local",
        password: PASSWORD,
        fullName: "Менеджер",
        role: "manager",
      })
    ).id;
    const db = getPool()!;
    await db.query(
      `INSERT INTO tanbot_max_accounts (user_id, max_user_id, max_chat_id, notifications_enabled)
       VALUES ($1::uuid, 8101, 8101, TRUE)
       ON CONFLICT (max_user_id) DO UPDATE SET user_id = EXCLUDED.user_id, notifications_enabled = TRUE, stopped_at = NULL`,
      [adminId],
    );
    await db.query(
      `INSERT INTO tanbot_max_accounts (user_id, max_user_id, max_chat_id, notifications_enabled)
       VALUES ($1::uuid, 8102, 8102, TRUE)
       ON CONFLICT (max_user_id) DO UPDATE SET user_id = EXCLUDED.user_id, notifications_enabled = TRUE, stopped_at = NULL`,
      [managerId],
    );
    adminCookie = await login("atm-admin@test.local");
    managerCookie = await login("atm-mgr@test.local");
    app = await loadApp();
  });

  after(async () => {
    setTanbotMaxMessageApiForTests(undefined);
    setOrkB24TransportForTests(undefined);
    setOrkWebhookFetchForTests(undefined);
    await closePool();
  });

  it("sends decision buttons for kb_question and only link for access_invite", async () => {
    const db = getPool()!;
    maxCalls.length = 0;
    const questionId = randomUUID();
    await db.query(
      `INSERT INTO kb_questions (id, kind, title, variant_a, state)
       VALUES ($1::uuid, 'conflict', 'Вопрос кнопки', $2::jsonb, 'open')`,
      [questionId, JSON.stringify({ who: "а", text: "Текст" })],
    );
    const qTask = await openAdminTask(db, "kb_question", questionId, "Библиотекарь ждёт", "Решите", "/kb/review", "kb");
    assert.ok(qTask);
    const invited = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: `inv-${randomUUID().slice(0, 8)}@test.local`,
      password: PASSWORD,
      fullName: "Новый",
      role: "manager",
      status: "invited",
    });
    const accessTask = await openAdminTask(
      db,
      "access_invite",
      invited.id,
      "Приглашение",
      "Проверьте",
      "/admin/access",
      "access",
    );
    assert.ok(accessTask);
    await flushAdminMaxOutbox();
    const qMsg = maxCalls.find((c) => c.kind === "send" && c.text.includes("Библиотекарь ждёт"));
    assert.ok(qMsg);
    assert.match(qMsg!.text, /Тандор ЛК: нужно ваше действие/);
    assert.match(qMsg!.text, /Вопрос кнопки/s);
    assert.ok(!qMsg!.text.includes("http"), "no url in text");
    const qPayload = JSON.stringify(qMsg!.buttons);
    assert.ok(qPayload.includes(`adm:${qTask}:accept`));
    assert.ok(qPayload.includes(`adm:${qTask}:reject`));
    assert.ok(qPayload.includes(`/admin/tasks?task=${qTask}`));
    const aMsg = maxCalls.find((c) => c.kind === "send" && c.text.includes("Приглашение"));
    assert.ok(aMsg);
    const aPayload = JSON.stringify(aMsg!.buttons);
    assert.ok(!aPayload.includes("adm:"), "access_invite has no decision payloads");
    assert.ok(aPayload.includes("Открыть в ЛК"));
  });

  it("admin press runs action; non-admin gets unavailable; repeat informs", async () => {
    const db = getPool()!;
    const questionId = randomUUID();
    await db.query(
      `INSERT INTO kb_questions (id, kind, title, variant_a, state)
       VALUES ($1::uuid, 'conflict', 'Колбэк', $2::jsonb, 'open')`,
      [questionId, JSON.stringify({ who: "а", text: "Текст" })],
    );
    const taskId = await openAdminTask(db, "kb_question", questionId, "Заголовок", "Шаг", "/kb/review", "kb");
    assert.ok(taskId);
    await flushAdminMaxOutbox();
    const sent = maxCalls.filter((c) => c.kind === "send").at(-1)!;
    const unavailable = await callback(8102, `adm:${taskId}:accept`, "cb-mgr");
    assert.equal(unavailable.status, 200);
    assert.equal(maxCalls.filter((c) => c.kind === "answer").at(-1)?.text, "Кнопка недоступна.");
    const ok = await callback(8101, `adm:${taskId}:accept`, "cb-ok");
    assert.equal(ok.status, 200);
    assert.equal(maxCalls.filter((c) => c.kind === "answer").at(-1)?.text, "Принято");
    const edit = maxCalls.find((c) => c.kind === "edit" && c.messageId === sent.messageId);
    assert.ok(edit, "message edited after decision");
    assert.match(edit!.text, /Решено: Принято/);
    await callback(8101, `adm:${taskId}:accept`, "cb-repeat");
    assert.equal(maxCalls.filter((c) => c.kind === "answer").at(-1)?.text, "Дело уже закрыто");
  });

  it("edits messenger message after LK action", async () => {
    const db = getPool()!;
    maxCalls.length = 0;
    const questionId = randomUUID();
    await db.query(
      `INSERT INTO kb_questions (id, kind, title, variant_a, state)
       VALUES ($1::uuid, 'conflict', 'Из ЛК', $2::jsonb, 'open')`,
      [questionId, JSON.stringify({ who: "а", text: "Текст" })],
    );
    const taskId = await openAdminTask(db, "kb_question", questionId, "Из ЛК", "Шаг", "/kb/review", "kb");
    assert.ok(taskId);
    await flushAdminMaxOutbox();
    const sent = maxCalls.filter((c) => c.kind === "send").at(-1)!;
    const res = await request(app)
      .post(`/api/admin/tasks/${taskId}/actions/reject`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(res.status, 200);
    assert.equal(res.body.result_text, "Отклонено");
    const edit = maxCalls.find((c) => c.kind === "edit" && c.messageId === sent.messageId);
    assert.ok(edit);
    assert.match(edit!.text, /Решено: Отклонено/);
  });

  it("closed ork_review messenger button returns Дело уже закрыто", async () => {
    const db = getPool()!;
    const b24TaskId = 905399;
    const taskId = (
      await db.query<{ id: string }>(
        `INSERT INTO admin_tasks (kind, dedupe_key, source, title, todo, path, status, done_at, result_text)
         VALUES ('ork_review', $1, 'ork', 'Старое дело Б24', 'Шаг', '/ork/claims', 'done', NOW(), 'Закрыто ранее')
         RETURNING id::text`,
        [String(b24TaskId)],
      )
    ).rows[0]!.id;
    const res = await callback(8101, `adm:${taskId}:create_claim`, "cb-closed-ork");
    assert.equal(res.status, 200);
    assert.equal(maxCalls.filter((c) => c.kind === "answer").at(-1)?.text, "Дело уже закрыто");
    const tg = await handleAdminTaskTelegramCallback(db, {
      payload: `adm:${taskId}:not_claim`,
      lkUserId: adminId,
    });
    assert.equal(tg?.text, "Дело уже закрыто");
  });

  it("stale payload returns устарела", async () => {
    const res = await callback(8101, "adm:00000000-0000-4000-8000-000000000099:accept", "cb-stale");
    assert.equal(res.status, 200);
    assert.equal(maxCalls.filter((c) => c.kind === "answer").at(-1)?.text, "Кнопка устарела.");
  });
});