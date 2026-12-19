import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import type { PoolClient } from "pg";
import { closePool, getPool, resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { onKbQuestionDecided } from "../../src/admin-tasks/hooks";
import { openAdminTask, resolveAdminTask } from "../../src/admin-tasks/service";
import { runAdminTasksWorkerOnce, setAdminTaskClockForTests } from "../../src/admin-tasks/worker";
import { createQuestion, decideQuestion } from "../../src/kb/service";
import { loadOrkConfig } from "../../src/ork/config";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";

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

async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await getPool()!.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

describe("admin tasks", { concurrency: false }, () => {
  let app: Awaited<ReturnType<typeof loadApp>>;
  let adminCookie = "";
  let managerCookie = "";
  let adminId = "";
  let inactiveAdminId = "";

  before(async () => {
    const databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    process.env.ORK_MESSENGER_DELIVERY_ENABLED = "true";
    await prepareDatabase(databaseUrl);
    adminId = (
      await createTestUser({
        databaseUrl,
        email: "at-admin@test.local",
        password: PASSWORD,
        fullName: "Админ задач",
        role: "admin",
      })
    ).id;
    inactiveAdminId = (
      await createTestUser({
        databaseUrl,
        email: "at-admin-off@test.local",
        password: PASSWORD,
        fullName: "Админ выкл",
        role: "admin",
      })
    ).id;
    await createTestUser({
      databaseUrl,
      email: "at-mgr@test.local",
      password: PASSWORD,
      fullName: "Менеджер",
      role: "manager",
    });
    await withClient(async (c) => {
      await c.query(`UPDATE users SET status = 'disabled' WHERE id = $1::uuid`, [inactiveAdminId]);
      await c.query(
        `INSERT INTO tanbot_telegram_accounts (user_id, telegram_user_id, telegram_chat_id, notifications_enabled)
         VALUES ($1::uuid, 7001, 7001, TRUE)
         ON CONFLICT (user_id) DO UPDATE SET notifications_enabled = TRUE, stopped_at = NULL`,
        [adminId],
      );
      await c.query(
        `INSERT INTO tanbot_telegram_accounts (user_id, telegram_user_id, telegram_chat_id, notifications_enabled, stopped_at)
         VALUES ($1::uuid, 7002, 7002, TRUE, NOW())`,
        [inactiveAdminId],
      );
    });
    adminCookie = await login("at-admin@test.local");
    managerCookie = await login("at-mgr@test.local");
    app = await loadApp();
  });

  after(async () => {
    setAdminTaskClockForTests(undefined);
    await closePool();
  });

  it("openAdminTask is idempotent and resolve allows reopen", async () => {
    const db = getPool()!;
    const first = await openAdminTask(db, "kb_question", "q-test-1", "Библиотекарь ждёт ответа", "Шаг", "/kb/review", "kb");
    assert.ok(first);
    const second = await openAdminTask(db, "kb_question", "q-test-1", "Библиотекарь ждёт ответа", "Шаг", "/kb/review", "kb");
    assert.equal(second, null);
    const lk = await db.query(
      `SELECT COUNT(*)::text AS n FROM tt_lk_notifications WHERE idempotency_key LIKE $1`,
      [`admin-task:lk:kb_question:q-test-1:create:${adminId}`],
    );
    assert.equal(lk.rows[0]?.n, "1");
    await resolveAdminTask(db, "kb_question", "q-test-1");
    const third = await openAdminTask(db, "kb_question", "q-test-1", "Библиотекарь ждёт ответа", "Шаг", "/kb/review", "kb");
    assert.ok(third);
  });

  it("notifies only active admins and respects messenger filters", async () => {
    const db = getPool()!;
    await openAdminTask(db, "kb_question", "q-notify-1", "Тест", "Шаг", "/kb/review", "kb");
    const outbox = await db.query(
      `SELECT COUNT(*)::text AS n FROM tanbot_notification_outbox WHERE idempotency_key LIKE $1`,
      [`admin-task:kb_question:q-notify-1:create:telegram:${adminId}:%`],
    );
    assert.ok(Number(outbox.rows[0]?.n) >= 1);
    const off = await db.query(
      `SELECT COUNT(*)::text AS n FROM tanbot_notification_outbox WHERE user_id = $1::uuid`,
      [inactiveAdminId],
    );
    assert.equal(off.rows[0]?.n, "0");
  });

  it("messengerDeliveryEnabled off still creates bell", async () => {
    const prev = process.env.ORK_MESSENGER_DELIVERY_ENABLED;
    process.env.ORK_MESSENGER_DELIVERY_ENABLED = "false";
    loadOrkConfig();
    const db = getPool()!;
    await openAdminTask(db, "kb_question", "q-no-msg", "Тест", "Шаг", "/kb/review", "kb");
    const outbox = await db.query(
      `SELECT COUNT(*)::text AS n FROM tanbot_notification_outbox WHERE idempotency_key LIKE 'admin-task:kb_question:q-no-msg:%'`,
    );
    assert.equal(outbox.rows[0]?.n, "0");
    const bell = await db.query(
      `SELECT COUNT(*)::text AS n FROM tt_lk_notifications WHERE idempotency_key = $1`,
      [`admin-task:lk:kb_question:q-no-msg:create:${adminId}`],
    );
    assert.equal(bell.rows[0]?.n, "1");
    process.env.ORK_MESSENGER_DELIVERY_ENABLED = prev;
    loadOrkConfig();
  });

  it("openAdminTask and hooks work on PoolClient inside a transaction", async () => {
    const questionId = randomUUID();
    await withClient(async (c) => {
      const id = await openAdminTask(c, "kb_question", questionId, "В транзакции", "Шаг", "/kb/review", "kb");
      assert.ok(id);
      const again = await openAdminTask(c, "kb_question", questionId, "В транзакции", "Шаг", "/kb/review", "kb");
      assert.equal(again, null);
      await onKbQuestionDecided(c, questionId);
      const row = await c.query<{ status: string }>(
        `SELECT status FROM admin_tasks WHERE kind = 'kb_question' AND dedupe_key = $1`,
        [questionId],
      );
      assert.equal(row.rows[0]?.status, "done");
    });
  });

  it("sends up to three daily reminders", async () => {
    const db = getPool()!;
    const remKey = randomUUID();
    await db.query(
      `INSERT INTO kb_questions (id, kind, title, variant_a, state)
       VALUES ($1::uuid, 'conflict', 'Напоминание тест', $2::jsonb, 'open')`,
      [remKey, JSON.stringify({ who: "a", text: "A" })],
    );
    try {
      const id = await openAdminTask(db, "kb_question", remKey, "Тест", "Шаг", "/kb/review", "kb");
      assert.ok(id);
      let base = Date.now();
      setAdminTaskClockForTests(() => new Date(base + 25 * 3600_000));
      await runAdminTasksWorkerOnce(db);
      const row1 = await db.query<{ notify_count: number }>(`SELECT notify_count FROM admin_tasks WHERE id = $1::uuid`, [id]);
      assert.equal(row1.rows[0]?.notify_count, 1);
      base += 25 * 3600_000;
      setAdminTaskClockForTests(() => new Date(base + 25 * 3600_000));
      await runAdminTasksWorkerOnce(db);
      await runAdminTasksWorkerOnce(db);
      const row3 = await db.query<{ notify_count: number }>(`SELECT notify_count FROM admin_tasks WHERE id = $1::uuid`, [id]);
      assert.equal(row3.rows[0]?.notify_count, 3);
      base += 25 * 3600_000;
      setAdminTaskClockForTests(() => new Date(base + 25 * 3600_000));
      await runAdminTasksWorkerOnce(db);
      const row4 = await db.query<{ notify_count: number }>(`SELECT notify_count FROM admin_tasks WHERE id = $1::uuid`, [id]);
      assert.equal(row4.rows[0]?.notify_count, 3);
      const reminderBells = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM tt_lk_notifications WHERE idempotency_key LIKE $1`,
        [`admin-task:lk:kb_question:${remKey}:reminder:%`],
      );
      const bellCountBeforeClose = Number(reminderBells.rows[0]?.n ?? 0);
      assert.equal(bellCountBeforeClose, 3);
      await resolveAdminTask(db, "kb_question", remKey);
      setAdminTaskClockForTests(() => new Date(base + 50 * 3600_000));
      await runAdminTasksWorkerOnce(db);
      const after = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM tt_lk_notifications WHERE idempotency_key LIKE $1`,
        [`admin-task:lk:kb_question:${remKey}:reminder:%`],
      );
      assert.equal(Number(after.rows[0]?.n ?? 0), bellCountBeforeClose);
      setAdminTaskClockForTests(undefined);
    } finally {
      await db.query(`DELETE FROM admin_tasks WHERE kind = 'kb_question' AND dedupe_key = $1`, [remKey]);
      await db.query(`DELETE FROM kb_questions WHERE id = $1::uuid`, [remKey]);
    }
  });

  it("kb question opens and closes on decide", async () => {
    const db = getPool()!;
    const q = await createQuestion(db, {
      kind: "conflict",
      title: "Вопрос",
      variantA: { who: "a", text: "A" },
    });
    const open = await db.query(`SELECT 1 FROM admin_tasks WHERE kind='kb_question' AND dedupe_key=$1 AND status='open'`, [q]);
    assert.equal(open.rowCount, 1);
    await decideQuestion(db, q, adminId, "accepted", null);
    const done = await db.query(`SELECT status FROM admin_tasks WHERE kind='kb_question' AND dedupe_key=$1`, [q]);
    assert.equal(done.rows[0]?.status, "done");
  });

  it("API access and manual done", async () => {
    const forbidden = await request(app).get("/api/admin/tasks").set(headers(managerCookie));
    assert.equal(forbidden.status, 403);
    const list = await request(app).get("/api/admin/tasks").set(headers(adminCookie));
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body.open));
    const id = await withClient((c) =>
      openAdminTask(c, "access_invite", adminId, "Приглашение", "Шаг", "/admin/access", "access"),
    );
    const done = await request(app).post(`/api/admin/tasks/${id}/done`).set(headers(adminCookie)).send({});
    assert.equal(done.status, 200);
    const row = await getPool()!.query(`SELECT status FROM admin_tasks WHERE id = $1::uuid`, [id]);
    assert.equal(row.rows[0]?.status, "done");
  });
});