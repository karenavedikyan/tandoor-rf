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

  it("ork_review message always has create_claim and not_claim buttons", async () => {
    const db = getPool()!;
    maxCalls.length = 0;
    const b24TaskId = 905200;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, 'Обычная без претенз', 999001, 'Кто-то', 'pretension_executor_not_staff')`,
      [b24TaskId],
    );
    const taskId = await openAdminTask(db, "ork_review", String(b24TaskId), "Б24 без метки", "Шаг", "/ork/claims", "ork");
    assert.ok(taskId);
    await flushAdminMaxOutbox();
    const msg = maxCalls.find((c) => c.kind === "send" && c.text.includes("Б24 без метки"));
    assert.ok(msg);
    const payload = JSON.stringify(msg!.buttons);
    assert.ok(payload.includes(`adm:${taskId}:create_claim`));
    assert.ok(payload.includes(`adm:${taskId}:not_claim`));
    const createIdx = payload.indexOf("create_claim");
    const notIdx = payload.indexOf("not_claim");
    assert.ok(createIdx >= 0 && notIdx > createIdx, "create_claim before not_claim in payload");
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

  it("ork_review create_claim refusal keeps task open with reason (MAX)", async () => {
    const db = getPool()!;
    maxCalls.length = 0;
    const outsiderB24 = 884001;
    const b24TaskId = 905301;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, 'ПРЕТЕНЗ чужой', $2, 'Не ОРК', 'pretension_executor_not_staff')`,
      [b24TaskId, outsiderB24],
    );
    const taskId = await openAdminTask(db, "ork_review", String(b24TaskId), "Отказ", "Шаг", "/ork/claims", "ork");
    assert.ok(taskId);
    setOrkB24TransportForTests(async (_method, body) => {
      const id = Number((body as { taskId?: number }).taskId);
      if (id !== b24TaskId) return { ok: false, code: "NOT_FOUND", message: "missing", retryable: false };
      return {
        ok: true,
        result: {
          task: {
            ID: String(b24TaskId),
            TITLE: "ПРЕТЕНЗ чужой",
            RESPONSIBLE_ID: String(outsiderB24),
            CREATED_DATE: "2026-12-10T12:00:00+03:00",
          },
        },
        next: null,
        total: null,
      };
    });
    const res = await callback(8101, `adm:${taskId}:create_claim`, "cb-ork-deny");
    assert.equal(res.status, 200);
    assert.match(maxCalls.filter((c) => c.kind === "answer").at(-1)?.text ?? "", /Не создано: исполнитель не входит в список сотрудников ОРК/);
    const open = await db.query<{ status: string }>(`SELECT status FROM admin_tasks WHERE id = $1::uuid`, [taskId]);
    assert.equal(open.rows[0]?.status, "open");
    setOrkB24TransportForTests(undefined);
  });

  it("ork_review create_claim success via Telegram handler mock", async () => {
    const db = getPool()!;
    const staffB24 = 884002;
    const staffUser = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: `ork-messenger-staff-${randomUUID().slice(0, 6)}@test.local`,
      password: PASSWORD,
      fullName: "ОРК messenger",
      role: "manager",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', $2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id = $2, active = TRUE`,
      [staffUser.id, staffB24],
    );
    const b24TaskId = 905302;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, 'ПРЕТЕНЗ создать', $2, 'ОРК', 'pretension_executor_not_staff')`,
      [b24TaskId, staffB24],
    );
    const taskId = await openAdminTask(db, "ork_review", String(b24TaskId), "Успех", "Шаг", "/ork/claims", "ork");
    assert.ok(taskId);
    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));
    setOrkB24TransportForTests(async (_method, body) => {
      const id = Number((body as { taskId?: number }).taskId);
      if (id !== b24TaskId) return { ok: false, code: "NOT_FOUND", message: "missing", retryable: false };
      return {
        ok: true,
        result: {
          task: {
            ID: String(b24TaskId),
            TITLE: "ПРЕТЕНЗ создать",
            RESPONSIBLE_ID: String(staffB24),
            CREATED_DATE: "2026-12-10T12:00:00+03:00",
          },
        },
        next: null,
        total: null,
      };
    });
    const ok = await handleAdminTaskTelegramCallback(db, { payload: `adm:${taskId}:create_claim`, lkUserId: adminId });
    assert.ok(ok);
    assert.match(ok!.text, /Рекламация создана, №905302/);
    const done = await db.query<{ status: string; done_channel: string }>(
      `SELECT status, done_channel FROM admin_tasks WHERE id = $1::uuid`,
      [taskId],
    );
    assert.equal(done.rows[0]?.status, "done");
    assert.equal(done.rows[0]?.done_channel, "telegram");
    const auditTg = await db.query<{ channel: string }>(
      `SELECT channel FROM ork_audit_log
        WHERE target = $1 AND action = 'admin.b24_review_reprocess'
        ORDER BY created_at DESC LIMIT 1`,
      [String(b24TaskId)],
    );
    assert.equal(auditTg.rows[0]?.channel, "telegram_in");
    const again = await handleAdminTaskTelegramCallback(db, { payload: `adm:${taskId}:create_claim`, lkUserId: adminId });
    assert.equal(again?.text, "Дело уже закрыто");
    setOrkB24TransportForTests(undefined);
    setOrkWebhookFetchForTests(undefined);
  });

  it("ork_review create_claim CLAIM_EXISTS with open queue informs admin (MAX)", async () => {
    const db = getPool()!;
    maxCalls.length = 0;
    const b24TaskId = 905303;
    const claimId = randomUUID();
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, 'ПРЕТЕНЗ дубль', 884003, 'Кто-то', 'pretension_executor_not_staff')`,
      [b24TaskId],
    );
    await db.query(
      `INSERT INTO ork_claims (id, b24_task_id, claim_no, client_name) VALUES ($1::uuid, $2, $3, 'Клиент')`,
      [claimId, b24TaskId, String(b24TaskId)],
    );
    const taskId = await openAdminTask(db, "ork_review", String(b24TaskId), "Уже есть рекл", "Шаг", "/ork/claims", "ork");
    assert.ok(taskId);
    const res = await callback(8101, `adm:${taskId}:create_claim`, "cb-claim-exists");
    assert.equal(res.status, 200);
    assert.equal(
      maxCalls.filter((c) => c.kind === "answer").at(-1)?.text,
      "Не создано: по этой задаче рекламация уже есть",
    );
    const open = await db.query<{ status: string }>(`SELECT status FROM admin_tasks WHERE id = $1::uuid`, [taskId]);
    assert.equal(open.rows[0]?.status, "open");
  });

  it("ork_review create_claim CLAIM_EXISTS with open queue informs admin (Telegram)", async () => {
    const db = getPool()!;
    const b24TaskId = 905304;
    const claimId = randomUUID();
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, 'ПРЕТЕНЗ дубль tg', 884004, 'Кто-то', 'pretension_executor_not_staff')`,
      [b24TaskId],
    );
    await db.query(
      `INSERT INTO ork_claims (id, b24_task_id, claim_no, client_name) VALUES ($1::uuid, $2, $3, 'Клиент')`,
      [claimId, b24TaskId, String(b24TaskId)],
    );
    const taskId = await openAdminTask(db, "ork_review", String(b24TaskId), "Уже есть рекл tg", "Шаг", "/ork/claims", "ork");
    assert.ok(taskId);
    const reply = await handleAdminTaskTelegramCallback(db, {
      payload: `adm:${taskId}:create_claim`,
      lkUserId: adminId,
    });
    assert.equal(reply?.text, "Не создано: по этой задаче рекламация уже есть");
    const open = await db.query<{ status: string }>(`SELECT status FROM admin_tasks WHERE id = $1::uuid`, [taskId]);
    assert.equal(open.rows[0]?.status, "open");
  });

  it("ork_review create_claim success via MAX records max_in audit", async () => {
    const db = getPool()!;
    maxCalls.length = 0;
    const staffB24 = 884005;
    const staffUser = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: `ork-messenger-max-${randomUUID().slice(0, 6)}@test.local`,
      password: PASSWORD,
      fullName: "ОРК MAX audit",
      role: "manager",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', $2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id = $2, active = TRUE`,
      [staffUser.id, staffB24],
    );
    const b24TaskId = 905305;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, 'ПРЕТЕНЗ max audit', $2, 'ОРК', 'pretension_executor_not_staff')`,
      [b24TaskId, staffB24],
    );
    const taskId = await openAdminTask(db, "ork_review", String(b24TaskId), "MAX audit", "Шаг", "/ork/claims", "ork");
    assert.ok(taskId);
    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));
    setOrkB24TransportForTests(async (_method, body) => {
      const id = Number((body as { taskId?: number }).taskId);
      if (id !== b24TaskId) return { ok: false, code: "NOT_FOUND", message: "missing", retryable: false };
      return {
        ok: true,
        result: {
          task: {
            ID: String(b24TaskId),
            TITLE: "ПРЕТЕНЗ max audit",
            RESPONSIBLE_ID: String(staffB24),
            CREATED_DATE: "2026-12-10T12:00:00+03:00",
          },
        },
        next: null,
        total: null,
      };
    });
    const res = await callback(8101, `adm:${taskId}:create_claim`, "cb-max-audit");
    assert.equal(res.status, 200);
    assert.match(maxCalls.filter((c) => c.kind === "answer").at(-1)?.text ?? "", /Рекламация создана, №905305/);
    const auditMax = await db.query<{ channel: string }>(
      `SELECT channel FROM ork_audit_log
        WHERE target = $1 AND action = 'admin.b24_review_reprocess'
        ORDER BY created_at DESC LIMIT 1`,
      [String(b24TaskId)],
    );
    assert.equal(auditMax.rows[0]?.channel, "max_in");
    setOrkB24TransportForTests(undefined);
    setOrkWebhookFetchForTests(undefined);
  });

  it("stale payload returns устарела", async () => {
    const res = await callback(8101, "adm:00000000-0000-4000-8000-000000000099:accept", "cb-stale");
    assert.equal(res.status, 200);
    assert.equal(maxCalls.filter((c) => c.kind === "answer").at(-1)?.text, "Кнопка устарела.");
  });
});