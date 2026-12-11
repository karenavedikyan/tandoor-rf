import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setTanbotMaxMessageApiForTests, type TanbotMaxMessageApi } from "../../src/ork/messenger/tanbot-message-api";
import { processTanbotMaxNotificationOutbox } from "../../src/tanbot-max/outbox-worker";
import { loadTanbotMaxStage2Config } from "../../src/tanbot-max/stage2-config";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { getPool } from "../../src/db/pool";
import { runOrkApprovalRemindersOnce, setOrkReminderClockForTests } from "../../src/ork/reminder-scheduler";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const TANBOT_MAX_SECRET = "test-max-webhook-secret-min-16";
const AGENT_TOKEN = "agent-webhook-token-123";

type MaxCall = { kind: "send"; userId?: string; text: string; buttons?: unknown };
type HookCall = { body: Record<string, unknown>; headers: Record<string, string> };

const maxCalls: MaxCall[] = [];
const hookCalls: HookCall[] = [];
let midSeq = 0;

const mockMax: TanbotMaxMessageApi = {
  async sendMessage({ userId, text, buttons }) {
    midSeq += 1;
    maxCalls.push({ kind: "send", userId: userId.toString(), text, buttons });
    return { ok: true, messageId: `mid.r.${midSeq}`, chatId: userId };
  },
  async editMessage() {
    return { ok: true };
  },
  async answerCallback() {
    return { ok: true };
  },
};

const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  hookCalls.push({ headers, body: JSON.parse(String(init?.body)) });
  return new Response("{}", { status: 200 });
}) as typeof fetch;

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};

function agent(method: "put" | "post", path: string) {
  return request(app)[method](`/api/ork/v1${path}`).set("Content-Type", "application/json").set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "post", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies[who]! });
}

async function flushOrkMaxOutbox() {
  const loaded = loadTanbotMaxStage2Config();
  if (!loaded.ok) throw new Error(loaded.message);
  const transport = async (input: { userId: bigint; text: string; inlineButtons?: unknown }) => {
    const sent = await mockMax.sendMessage({ userId: input.userId, text: input.text, buttons: input.inlineButtons as never });
    return sent.ok ? { ok: true as const, result: { message: { body: { mid: sent.messageId } } } } : { ok: false as const, code: "ERR", message: "fail", retryable: false };
  };
  await processTanbotMaxNotificationOutbox(db, loaded.config, transport as never, { deliveryEnabled: true, limit: 50 });
}

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/111318/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: `Клиент ${taskId}`, inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Менеджер", b24_id: 501 },
    fields: { product: "Товар", defect_reason: "Брак", client_requirement: "Замена" },
    category: "VH",
    type: "defect",
    stage: "P4",
    sla: { decision_due: "2026-12-11T18:00:00+03:00" },
    test_mode: true,
    ...over,
  };
}

function approvalBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    claim_b24_task_id: taskId,
    stage: "P4",
    approver_roles: ["ork_head"],
    approver_b24_ids: [111318],
    question: "Согласовать замену?",
    due_at: "2026-12-11T15:00:00+03:00",
    ...over,
  };
}

function mskDate(y: number, m: number, d: number, h: number, min: number): Date {
  return new Date(`${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}:00+03:00`);
}

describe("ORK stage 2 reminders and SLA", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true",
      ORK_AGENT_API_KEY: AGENT_KEY,
      AGENT_WEBHOOK_URL: "http://127.0.0.1:9/agent-hook",
      AGENT_WEBHOOK_TOKEN: AGENT_TOKEN,
      ORK_MESSENGER_DELIVERY_ENABLED: "true",
      ORK_PUBLIC_ORIGIN: "https://lk.tandoor.ru",
      TANBOT_MAX_ENABLED: "true",
      TANBOT_MAX_WEBHOOK_ENABLED: "true",
      TANBOT_MAX_BOT_TOKEN: "test-max-bot-token-32chars-minimum",
      TANBOT_MAX_WEBHOOK_SECRET: TANBOT_MAX_SECRET,
      TANBOT_MAX_BOT_USERNAME: "tandoor_test_bot",
      TANBOT_MAX_EXPECTED_USERNAME: "tandoor_test_bot",
      TANBOT_MAX_LINK_TOKEN_PEPPER: "test-max-link-pepper-min-16-chars",
    });
    await prepareDatabase(url);
    db = new Pool({ connectionString: url, max: 3 });
    const orkEmail = "ork2@ork.test";
    const adminEmail = "admin2@ork.test";
    const ork = await createTestUser({ databaseUrl: url, email: orkEmail, password: PASSWORD, fullName: "Специалист ОРК Тестовый", role: "manager" });
    const admin = await createTestUser({ databaseUrl: url, email: adminEmail, password: PASSWORD, fullName: "Администратор Тестовый", role: "admin" });
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [key, email] of Object.entries({ ork: orkEmail, admin: adminEmail })) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({ email, password: PASSWORD });
      assert.equal(res.status, 200, `login ${key}`);
      cookies[key] = res.headers["set-cookie"]![0]!.split(";")[0]!;
    }
    await lk("put", `/admin/profiles/${ork.id}`, "admin").send({ ork_role: "ork_head", b24_user_id: 111318 });
    await db.query(
      `INSERT INTO tanbot_max_accounts (user_id, max_user_id, max_chat_id, max_username, notifications_enabled, linked_at)
       VALUES ($1::uuid, 8001, 8001, 'ork2', TRUE, NOW())
       ON CONFLICT (max_user_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
      [ork.id],
    );
    await db.query(`UPDATE ork_settings SET admin_notify_copy=TRUE, admin_notify_user_id=$1::uuid WHERE id=1`, [admin.id]);
    setTanbotMaxMessageApiForTests(mockMax);
    setOrkWebhookFetchForTests(mockFetch);
  });

  after(async () => {
    setOrkReminderClockForTests(undefined);
    setTanbotMaxMessageApiForTests(undefined);
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  it("migration 093 is idempotent", async () => {
    const { runMigrations } = await import("../../src/db/migrate-runner");
    const second = await runMigrations({ databaseUrl: getIntegrationDatabaseUrl() });
    assert.deepEqual(second, []);
  });

  it("pre-due reminder sends once to LK and MAX with original buttons", async () => {
    const taskId = 1056301;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const created = await agent("post", "/approvals").send(approvalBody(taskId, { due_at: "2026-12-11T15:00:00+03:00" }));
    const aprId = created.body.approval_id as string;
    maxCalls.length = 0;
    const tMinus1h = mskDate(2026, 12, 11, 14, 0);
    setOrkReminderClockForTests(() => tMinus1h);
    const s1 = await runOrkApprovalRemindersOnce(db);
    assert.equal(s1.preDue, 1);
    await flushOrkMaxOutbox();
    const s2 = await runOrkApprovalRemindersOnce(db);
    assert.equal(s2.preDue, 0);
    const inbox = await lk("get", "/approvals?tab=waiting_me", "ork");
    assert.ok(inbox.body.reminders.some((r: { approval_id: string }) => r.approval_id === aprId));
    const reminderMsg = maxCalls.find((m) => m.text.includes("до срока 1 час"));
    assert.ok(reminderMsg, "MAX pre-due reminder");
    assert.ok(JSON.stringify(reminderMsg.buttons).includes(`ork:${aprId}:ok`));
    assert.ok(JSON.stringify(reminderMsg.buttons).includes("/ork/claims/"));
    await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    setOrkReminderClockForTests(undefined);
  });

  it("overdue: one approval.overdue webhook, admin copy, 2h cadence in work window", async () => {
    const taskId = 1056302;
    hookCalls.length = 0;
    maxCalls.length = 0;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const created = await agent("post", "/approvals").send(approvalBody(taskId, { due_at: "2026-12-11T10:00:00+03:00" }));
    const aprId = created.body.approval_id as string;
    const overdueAt = mskDate(2026, 12, 11, 10, 5);
    setOrkReminderClockForTests(() => overdueAt);
    const hooksBefore = hookCalls.length;
    await runOrkApprovalRemindersOnce(db);
    const pool = getPool()!;
    await deliverDueAgentEvents(pool);
    const overdueEvents = hookCalls.slice(hooksBefore).filter((h) => h.body.event === "approval.overdue" && h.body.approval_id === aprId);
    assert.equal(overdueEvents.length, 1);
    assert.deepEqual(overdueEvents[0]!.body.pending_roles, ["ork_specialist"]);
    await flushOrkMaxOutbox();
    const adminCopies = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_admin_copy_inbox WHERE kind='approval_overdue' AND approval_id=$1`,
      [aprId],
    );
    assert.ok(Number(adminCopies.rows[0]?.n) >= 1);
    await runOrkApprovalRemindersOnce(db);
    assert.equal(hookCalls.filter((h) => h.body.event === "approval.overdue" && h.body.approval_id === aprId).length, 1);
    const t12 = mskDate(2026, 12, 11, 12, 15);
    setOrkReminderClockForTests(() => t12);
    const s12 = await runOrkApprovalRemindersOnce(db);
    assert.equal(s12.overdue, 1);
    const night = mskDate(2026, 12, 11, 22, 0);
    setOrkReminderClockForTests(() => night);
    const sNight = await runOrkApprovalRemindersOnce(db);
    assert.equal(sNight.overdue, 0);
    await agent("post", `/approvals/${aprId}/cancel`).send({});
    setOrkReminderClockForTests(undefined);
  });

  it("decided and cancelled approvals receive no reminders", async () => {
    const taskId = 1056303;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const c = await agent("post", "/approvals").send(approvalBody(taskId, { due_at: "2026-12-11T15:00:00+03:00" }));
    const aprId = c.body.approval_id as string;
    await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    maxCalls.length = 0;
    setOrkReminderClockForTests(() => mskDate(2026, 12, 11, 14, 0));
    const stats = await runOrkApprovalRemindersOnce(db);
    assert.equal(stats.preDue + stats.overdue, 0);
    await agent("put", `/claims/${taskId + 1}`).send(claimBody(taskId + 1));
    const c2 = await agent("post", "/approvals").send(approvalBody(taskId + 1, { due_at: "2026-12-11T15:00:00+03:00" }));
    await agent("post", `/approvals/${c2.body.approval_id}/cancel`).send({});
    setOrkReminderClockForTests(() => mskDate(2026, 12, 11, 14, 0));
    const stats2 = await runOrkApprovalRemindersOnce(db);
    assert.equal(stats2.preDue + stats2.overdue, 0);
  });

  it("claims API exposes sla states", async () => {
    const taskId = 1056304;
    const dueWarn = new Date(Date.now() + 45 * 60 * 1000);
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId, {
      stage: "P4",
      sla: { decision_due: dueWarn.toISOString() },
    }));
    const claimId = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [taskId])).rows[0]!.id;
    const card = await lk("get", `/claims/${claimId}`, "ork");
    assert.equal(card.body.claim.sla, "warn");
    assert.ok(card.body.claim.sla_due_at);
    assert.ok(card.body.claim.sla_targets);
  });
});