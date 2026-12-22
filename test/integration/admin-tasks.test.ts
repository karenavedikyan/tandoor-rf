import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import type { PoolClient } from "pg";
import { closePool, getPool, resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { onKbQuestionDecided, onOrkApprovalOverdue } from "../../src/admin-tasks/hooks";
import { getAdminTaskById, openAdminTask, resolveAdminTask } from "../../src/admin-tasks/service";
import { runAdminTasksWorkerOnce, setAdminTaskClockForTests } from "../../src/admin-tasks/worker";
import { createQuestion, decideQuestion } from "../../src/kb/service";
import { setOrkB24TransportForTests } from "../../src/ork/b24-events/b24-read";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { loadOrkConfig } from "../../src/ork/config";
import { sampleWebhookConfig } from "../helpers/bitrix24-mock-fetch";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const WEBHOOK_URL = "http://127.0.0.1:9/agent-hook";
const AGENT_TOKEN = "agent-webhook-token-123";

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
    process.env.ORK_ENABLED = "true";
    process.env.AGENT_WEBHOOK_URL = WEBHOOK_URL;
    process.env.AGENT_WEBHOOK_TOKEN = AGENT_TOKEN;
    process.env.BITRIX24_ENABLED = "true";
    process.env.BITRIX24_WEBHOOK_URL = sampleWebhookConfig().webhookBaseUrl;
    process.env.BITRIX24_PORTAL_PUBLIC_URL = "https://example.bitrix24.ru";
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
    setOrkWebhookFetchForTests(undefined);
    setOrkB24TransportForTests(undefined);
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
      [`admin-task:lk:${first}:kb_question:q-test-1:create:${adminId}`],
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
    const taskRow = await db.query<{ id: string }>(
      `SELECT id::text FROM admin_tasks WHERE kind = 'kb_question' AND dedupe_key = 'q-no-msg' AND status = 'open'`,
    );
    const noMsgTaskId = taskRow.rows[0]?.id;
    assert.ok(noMsgTaskId);
    const bell = await db.query(
      `SELECT COUNT(*)::text AS n FROM tt_lk_notifications WHERE idempotency_key = $1`,
      [`admin-task:lk:${noMsgTaskId}:kb_question:q-no-msg:create:${adminId}`],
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
        [`admin-task:lk:${id}:kb_question:${remKey}:reminder:%`],
      );
      const bellCountBeforeClose = Number(reminderBells.rows[0]?.n ?? 0);
      assert.equal(bellCountBeforeClose, 3);
      await resolveAdminTask(db, "kb_question", remKey);
      setAdminTaskClockForTests(() => new Date(base + 50 * 3600_000));
      await runAdminTasksWorkerOnce(db);
      const after = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM tt_lk_notifications WHERE idempotency_key LIKE $1`,
        [`admin-task:lk:${id}:kb_question:${remKey}:reminder:%`],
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

  it("decisions API: context, actions, guards", async () => {
    const db = getPool()!;
    const qId = await createQuestion(db, {
      kind: "conflict",
      title: "Контекст вопроса",
      variantA: { who: "Материал А", text: "Текст варианта А" },
      variantB: { who: "Материал Б", text: "Текст варианта Б" },
    });
    const qTask = await db.query<{ id: string }>(
      `SELECT id::text FROM admin_tasks WHERE kind='kb_question' AND dedupe_key=$1`,
      [qId],
    );
    const questionTaskId = qTask.rows[0]!.id;

    const draftId = randomUUID();
    await db.query(
      `INSERT INTO kb_entries (id, title, body_text, entry_type, departments, tags, status, created_by)
       VALUES ($1::uuid, 'Черновик тест', 'Начало текста черновика для администратора', 'faq', ARRAY['sales'], ARRAY[]::text[], 'review', $2::uuid)`,
      [draftId, adminId],
    );
    await openAdminTask(db, "kb_draft", draftId, "Черновик", "Шаг", "/kb", "kb");
    const draftTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE kind='kb_draft' AND dedupe_key=$1`, [draftId])
    ).rows[0]!.id;

    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));
    const deliveryKey = `admin-task-test-${randomUUID()}`;
    await db.query(
      `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload, status, attempts, last_http_status)
       VALUES ($1, 'approval.decided', '{}'::jsonb, 'failed', 1, 502)`,
      [deliveryKey],
    );
    await openAdminTask(db, "ork_delivery", "agents", "Доставка", "Шаг", "/ork/agents", "ork");
    const deliveryTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE kind='ork_delivery' AND status='open' ORDER BY created_at DESC LIMIT 1`)
    ).rows[0]!.id;

    const claimId = randomUUID();
    const aprId = `apr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await db.query(
      `INSERT INTO ork_claims (id, b24_task_id, claim_no, client_name) VALUES ($1::uuid, 903001, '9030', 'Клиент')`,
      [claimId],
    );
    await db.query(
      `INSERT INTO ork_approvals (id, claim_id, stage, question, due_at, status, draft_text)
       VALUES ($1, $2::uuid, 'P4', 'Согласовать?', NOW() - INTERVAL '2 hours', 'pending', 'Текст решения')`,
      [aprId, claimId],
    );
    await db.query(
      `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason)
       VALUES ($1, $2::uuid, 'ork_head', 'requested')`,
      [aprId, adminId],
    );
    await onOrkApprovalOverdue(db, aprId, "9030", claimId);
    const overdueTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE kind='ork_overdue' AND dedupe_key=$1`, [aprId])
    ).rows[0]!.id;

    const inviteUserId = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, password_hash, full_name, role, status, b24_user_id)
       VALUES ($1::uuid, 'invite-dec@test.local', 'hash', 'Приглашённый', 'manager', 'invited', 991001)`,
      [inviteUserId],
    );
    await openAdminTask(db, "access_invite", inviteUserId, "Приглашение", "Шаг", "/admin/access", "access");
    const accessTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE kind='access_invite' AND dedupe_key=$1`, [
        inviteUserId,
      ])
    ).rows[0]!.id;

    const ctxKb = await request(app).get(`/api/admin/tasks/${questionTaskId}/context`).set(headers(adminCookie));
    assert.equal(ctxKb.status, 200);
    assert.equal(ctxKb.body.context.question, "Принять или отклонить?");
    assert.equal(ctxKb.body.context.quote, null);
    assert.equal(ctxKb.body.context.actions.length, 3);

    const ctxDraft = await request(app).get(`/api/admin/tasks/${draftTask}/context`).set(headers(adminCookie));
    assert.ok(ctxDraft.body.context.facts.some((f: { label: string; value: string }) => f.label === "Раздел" && f.value.includes("Продажи")));

    const ctxOverdue = await request(app).get(`/api/admin/tasks/${overdueTask}/context`).set(headers(adminCookie));
    assert.equal(ctxOverdue.status, 200);
    assert.ok(
      ctxOverdue.body.context.facts.some((f: { label: string }) => f.label === "Напоминания"),
    );
    assert.ok(!ctxOverdue.body.context.actions.some((a: { code: string }) => a.code === "remind_approver"));

    const leaked = await request(app).get(`/api/admin/tasks/${accessTask}/context`).set(headers(adminCookie));
    const blob = JSON.stringify(leaked.body);
    assert.ok(!blob.includes("inviteToken"));
    assert.ok(!/\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/.test(blob));
    assert.ok(leaked.body.context.facts.some((f: { value: string }) => f.value === "Менеджер"));

    const forbidden = await request(app)
      .post(`/api/admin/tasks/${questionTaskId}/actions/accept`)
      .set(headers(managerCookie))
      .send({});
    assert.equal(forbidden.status, 403);

    const accept = await request(app)
      .post(`/api/admin/tasks/${questionTaskId}/actions/accept`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(accept.status, 200);
    assert.equal(accept.body.closed, true);
    const acceptAgain = await request(app)
      .post(`/api/admin/tasks/${questionTaskId}/actions/accept`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(acceptAgain.status, 409);

    const approveDraft = await request(app)
      .post(`/api/admin/tasks/${draftTask}/actions/approve`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(approveDraft.status, 200);

    const retryOk = await request(app)
      .post(`/api/admin/tasks/${deliveryTask}/actions/retry_delivery`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(retryOk.status, 200);
    assert.equal(retryOk.body.closed, true);
    assert.match(retryOk.body.result_text, /Доставлено 1 из 1/);
  });


  it("ork_delivery retry leaves task open when delivery fails", async () => {
    const db = getPool()!;
    await db.query(`DELETE FROM ork_agent_webhook_outbox WHERE status IN ('failed', 'pending')`);
    setOrkWebhookFetchForTests(async () => new Response("err", { status: 502 }));
    const deliveryKey = `admin-task-fail-${randomUUID()}`;
    await db.query(
      `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload, status, attempts, last_http_status, last_error)
       VALUES ($1, 'approval.decided', '{}'::jsonb, 'failed', 1, 502, 'HTTP_502')`,
      [deliveryKey],
    );
    const taskId = await openAdminTask(db, "ork_delivery", `retry-fail-${randomUUID()}`, "Доставка", "Шаг", "/ork/agents", "ork");
    assert.ok(taskId);
    const res = await request(app)
      .post(`/api/admin/tasks/${taskId}/actions/retry_delivery`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(res.status, 200);
    assert.equal(res.body.closed, false);
    assert.match(res.body.result_text, /Доставлено 0 из 1/);
    assert.match(res.body.result_text, /HTTP_502/);
    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));
  });

  it("done tab visibility, archive purge, and journal", async () => {
    const db = getPool()!;
    const adminUserId = adminId;
    const insertDone = async (dedupeKey: string, daysAgo: number, resultText: string) => {
      const r = await db.query<{ id: string }>(
        `INSERT INTO admin_tasks (kind, dedupe_key, source, title, todo, path, status, done_at, result_text, done_by, done_channel)
         VALUES ('kb_question', $1, 'kb', 'Тест retention', 'Шаг', '/kb/review', 'done',
                 NOW() - ($2::int * INTERVAL '1 day'), $3, $4::uuid, 'lk')
         RETURNING id::text`,
        [dedupeKey, daysAgo, resultText, adminUserId],
      );
      return r.rows[0]!.id;
    };

    const legacyOrkReview = (
      await db.query<{ id: string }>(
        `INSERT INTO admin_tasks (kind, dedupe_key, source, title, todo, path, status, done_at, result_text, done_by, done_channel)
         VALUES ('ork_review', '901888', 'ork', 'Задача Б24 legacy', 'Шаг', '/ork/claims', 'done',
                 NOW() - INTERVAL '1 day', 'Правило изменено: рекламации создаёт только Координатор', $1::uuid, 'lk')
         RETURNING id::text`,
        [adminUserId],
      )
    ).rows[0]!.id;

    const recentId = await insertDone(`ret-recent-${randomUUID()}`, 2, "Недавно решено");
    const archivedId = await insertDone(`ret-archived-${randomUUID()}`, 4, "В архиве");
    const purgeKey = `ret-purge-${randomUUID()}`;
    const purgeId = await insertDone(purgeKey, 8, "К удалению");
    const oldOpenId = await openAdminTask(db, "kb_question", `ret-open-${randomUUID()}`, "Старое открытое", "Шаг", "/kb/review", "kb");
    assert.ok(oldOpenId);
    await db.query(
      `UPDATE admin_tasks SET created_at = NOW() - INTERVAL '30 days' WHERE id = $1::uuid`,
      [oldOpenId],
    );

    const list = await request(app).get("/api/admin/tasks").set(headers(adminCookie));
    assert.equal(list.status, 200);
    const doneIds = (list.body.done as { id: string }[]).map((t) => t.id);
    assert.ok(doneIds.includes(recentId));
    const legacyRow = (list.body.done as { id: string; title: string; result_text: string }[]).find(
      (t) => t.id === legacyOrkReview,
    );
    assert.ok(legacyRow);
    assert.equal(legacyRow!.title, "Задача Б24 legacy");
    assert.match(legacyRow!.result_text ?? "", /Координатор/);
    assert.ok(!doneIds.includes(archivedId));
    assert.ok(!doneIds.includes(purgeId));
    assert.equal(list.body.counts.done, doneIds.length);

    const archivedCtx = await request(app).get(`/api/admin/tasks/${archivedId}/context`).set(headers(adminCookie));
    assert.equal(archivedCtx.status, 409);
    assert.ok(await getAdminTaskById(db, archivedId));

    await db.query(
      `INSERT INTO admin_task_messenger_deliveries (task_id, admin_user_id, channel, messenger_user_id, status)
       VALUES ($1::uuid, $2::uuid, 'max', '9001', 'sent')`,
      [purgeId, adminUserId],
    );

    const stats1 = await runAdminTasksWorkerOnce(db);
    assert.equal(stats1.purged, 1);
    assert.equal(await getAdminTaskById(db, purgeId), null);
    const deliveriesPurged = await db.query(
      `SELECT COUNT(*)::text AS n FROM admin_task_messenger_deliveries WHERE task_id = $1::uuid`,
      [purgeId],
    );
    assert.equal(deliveriesPurged.rows[0]?.n, "0");
    assert.ok(await getAdminTaskById(db, archivedId));
    assert.ok(await getAdminTaskById(db, oldOpenId));

    const journal = await db.query<{
      kind: string;
      source: string;
      subject_key: string;
      result_text: string;
      done_by: string;
      done_channel: string;
    }>(
      `SELECT kind, source, subject_key, result_text, done_by::text, done_channel
         FROM admin_task_journal WHERE subject_key = $1`,
      [purgeKey],
    );
    assert.equal(journal.rowCount, 1);
    assert.equal(journal.rows[0]?.kind, "kb_question");
    assert.equal(journal.rows[0]?.source, "kb");
    assert.equal(journal.rows[0]?.subject_key, purgeKey);
    assert.equal(journal.rows[0]?.result_text, "К удалению");
    assert.equal(journal.rows[0]?.done_by, adminUserId);
    assert.equal(journal.rows[0]?.done_channel, "lk");

    const purgeKey2 = `ret-purge2-${randomUUID()}`;
    await insertDone(purgeKey2, 9, "Второе удаление");
    const statsPurge2 = await runAdminTasksWorkerOnce(db);
    assert.equal(statsPurge2.purged, 1);
    const stats2 = await runAdminTasksWorkerOnce(db);
    assert.equal(stats2.purged, 0);
    const journal2 = await db.query(`SELECT COUNT(*)::text AS n FROM admin_task_journal WHERE subject_key = $1`, [purgeKey2]);
    assert.equal(journal2.rows[0]?.n, "1");

    const mgrList = await request(app).get("/api/admin/tasks").set(headers(managerCookie));
    assert.equal(mgrList.status, 403);
  });

  it("migration 118 resolves previously open ork_review admin tasks and review queue rows", async () => {
    const db = getPool()!;
    const b24TaskId = 901118;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, reason, resolution_note)
       VALUES ($1, 'Старая задача Б24', 'staff_pretens', 'Было в очереди')
       ON CONFLICT (b24_task_id) DO UPDATE SET
         resolved_at = NULL,
         resolution = NULL,
         resolution_note = 'Было в очереди'`,
      [b24TaskId],
    );
    await db.query(`DELETE FROM admin_tasks WHERE kind = 'ork_review' AND dedupe_key = $1`, [String(b24TaskId)]);
    await db.query(
      `INSERT INTO admin_tasks (kind, dedupe_key, source, title, todo, path, status)
       VALUES ('ork_review', $1, 'ork', 'Разбор задачи Б24', 'Решить', '/ork/claims', 'open')`,
      [String(b24TaskId)],
    );
    await db.query(`
      UPDATE admin_tasks
         SET status = 'done',
             done_at = COALESCE(done_at, NOW()),
             result_text = 'Правило изменено: рекламации создаёт только Координатор'
       WHERE kind = 'ork_review' AND status = 'open';
      UPDATE ork_b24_review_queue
         SET resolved_at = COALESCE(resolved_at, NOW()),
             resolution = COALESCE(resolution, 'ignored'),
             resolution_note = CASE
               WHEN BTRIM(resolution_note) = '' THEN 'Правило изменено: рекламации создаёт только Координатор'
               WHEN resolution_note NOT LIKE '%Правило изменено: рекламации создаёт только Координатор%'
               THEN resolution_note || E'\\nПравило изменено: рекламации создаёт только Координатор'
               ELSE resolution_note
             END
       WHERE resolved_at IS NULL;
    `);
    const openTasks = await db.query(
      `SELECT 1 FROM admin_tasks WHERE kind = 'ork_review' AND status = 'open' AND dedupe_key = $1`,
      [String(b24TaskId)],
    );
    assert.equal(openTasks.rowCount, 0);
    const queueRow = await db.query<{ resolved_at: Date | null; resolution_note: string }>(
      `SELECT resolved_at, resolution_note FROM ork_b24_review_queue WHERE b24_task_id = $1`,
      [b24TaskId],
    );
    assert.ok(queueRow.rows[0]?.resolved_at);
    assert.match(queueRow.rows[0]!.resolution_note, /Правило изменено: рекламации создаёт только Координатор/);
    assert.match(queueRow.rows[0]!.resolution_note, /Было в очереди/);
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
    const doneAgain = await request(app).post(`/api/admin/tasks/${id}/done`).set(headers(adminCookie)).send({});
    assert.equal(doneAgain.status, 409);
    const row = await getPool()!.query<{ done_channel: string }>(
      `SELECT done_channel FROM admin_tasks WHERE id = $1::uuid`,
      [id],
    );
    assert.equal(row.rows[0]?.done_channel, "manual");
  });
});