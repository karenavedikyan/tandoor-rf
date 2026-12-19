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

    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, 'Задача без рекламации', $2, 'Исполнитель', 'pretension_executor_not_staff')`,
      [902001, 111318],
    );
    await openAdminTask(db, "ork_review", "902001", "Б24", "Шаг", "/ork/claims", "ork");
    const orkReviewTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE dedupe_key='902001'`)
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

    setOrkB24TransportForTests(async () => ({
      ok: false,
      code: "NETWORK_ERROR",
      message: "down",
      retryable: false,
    }));
    const ctxReview = await request(app).get(`/api/admin/tasks/${orkReviewTask}/context`).set(headers(adminCookie));
    setOrkB24TransportForTests(undefined);
    assert.equal(ctxReview.status, 200);
    assert.equal(ctxReview.body.context.question, "Это претензия клиента?");
    assert.ok(
      ctxReview.body.context.facts.some((f: { value: string }) =>
        f.value.includes("данные из очереди, Б24 недоступен"),
      ),
    );
    assert.ok(ctxReview.body.context.ext_link?.href);
    assert.ok(
      ctxReview.body.context.facts.some((f: { label: string; value: string }) =>
        f.label === "Причина" && f.value.includes("претензия"),
      ),
    );
    assert.ok(
      ctxReview.body.context.facts.some((f: { label: string; value: string }) =>
        f.label === "Создать рекламацию нельзя" && f.value.includes("метки претензии"),
      ),
    );
    assert.ok(ctxReview.body.context.actions.some((a: { code: string }) => a.code === "not_claim"));
    assert.ok(!ctxReview.body.context.actions.some((a: { code: string }) => a.code === "create_claim"));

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

  it("ork_review decisions: create claim, not claim, guards", async () => {
    const db = getPool()!;
    const staffB24 = 882001;
    const staffUser = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: "ork-review-staff@test.local",
      password: PASSWORD,
      fullName: "ОРК для дел",
      role: "manager",
      status: "active",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', $2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id = $2, active = TRUE`,
      [staffUser.id, staffB24],
    );

    const eligibleTaskId = 902100;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, $2, $3, 'ОРК исполнитель', 'pretension_executor_not_staff')`,
      [eligibleTaskId, "ПРЕТЕНЗ тест из дела", staffB24],
    );
    await openAdminTask(db, "ork_review", String(eligibleTaskId), "Б24 претензия", "Шаг", "/ork/claims", "ork");
    const eligibleAdminTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE dedupe_key = $1`, [String(eligibleTaskId)])
    ).rows[0]!.id;

    setOrkB24TransportForTests(async (_method, body) => {
      const taskId = Number((body as { taskId?: number }).taskId);
      if (taskId === eligibleTaskId) {
        return {
          ok: true,
          result: {
            task: {
              ID: String(taskId),
              TITLE: "ПРЕТЕНЗ тест из дела",
              RESPONSIBLE_ID: String(staffB24),
              CREATED_DATE: "2026-12-10T12:00:00+03:00",
            },
          },
          next: null,
          total: null,
        };
      }
      return { ok: false, code: "NOT_FOUND", message: "missing", retryable: false };
    });
    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));

    const ctxOk = await request(app)
      .get(`/api/admin/tasks/${eligibleAdminTask}/context`)
      .set(headers(adminCookie));
    assert.equal(ctxOk.status, 200);
    assert.ok(ctxOk.body.context.actions.some((a: { code: string }) => a.code === "create_claim"));
    assert.ok(ctxOk.body.context.actions.some((a: { code: string }) => a.code === "not_claim"));
    assert.ok(!ctxOk.body.context.facts.some((f: { label: string }) => f.label === "Создать рекламацию нельзя"));

    const createRes = await request(app)
      .post(`/api/admin/tasks/${eligibleAdminTask}/actions/create_claim`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(createRes.status, 200);
    assert.equal(createRes.body.closed, true);
    assert.match(createRes.body.result_text, /Рекламация создана, №902100/);
    const queueDone = await db.query<{ resolution: string; resolved_at: Date | null }>(
      `SELECT resolution, resolved_at FROM ork_b24_review_queue WHERE b24_task_id = $1`,
      [eligibleTaskId],
    );
    assert.equal(queueDone.rows[0]?.resolution, "claim_created");
    assert.ok(queueDone.rows[0]?.resolved_at);
    const claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1`, [eligibleTaskId]);
    assert.equal(claim.rowCount, 1);
    const adminDone = await db.query<{ status: string; result_text: string }>(
      `SELECT status, result_text FROM admin_tasks WHERE id = $1::uuid`,
      [eligibleAdminTask],
    );
    assert.equal(adminDone.rows[0]?.status, "done");
    assert.match(adminDone.rows[0]?.result_text ?? "", /902100/);

    const createAgain = await request(app)
      .post(`/api/admin/tasks/${eligibleAdminTask}/actions/create_claim`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(createAgain.status, 409);

    const ineligibleTaskId = 902101;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, 'ПРЕТЕНЗ без штата', $2, 'Чужой', 'pretension_executor_not_staff')`,
      [ineligibleTaskId, 882099],
    );
    await openAdminTask(db, "ork_review", String(ineligibleTaskId), "Б24", "Шаг", "/ork/claims", "ork");
    const ineligibleAdminTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE dedupe_key = $1`, [String(ineligibleTaskId)])
    ).rows[0]!.id;

    const ctxBad = await request(app)
      .get(`/api/admin/tasks/${ineligibleAdminTask}/context`)
      .set(headers(adminCookie));
    assert.ok(!ctxBad.body.context.actions.some((a: { code: string }) => a.code === "create_claim"));
    assert.ok(
      ctxBad.body.context.facts.some(
        (f: { label: string; value: string }) =>
          f.label === "Создать рекламацию нельзя" && f.value.includes("сотрудников ОРК"),
      ),
    );
    assert.ok(ctxBad.body.context.decision_notes?.[0]?.link?.href === "/ork/settings");

    const createBad = await request(app)
      .post(`/api/admin/tasks/${ineligibleAdminTask}/actions/create_claim`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(createBad.status, 409);
    const stillOpen = await db.query<{ status: string }>(
      `SELECT status FROM admin_tasks WHERE id = $1::uuid`,
      [ineligibleAdminTask],
    );
    assert.equal(stillOpen.rows[0]?.status, "open");

    const dismissTaskId = 902102;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, 'претензия dismiss', $2, 'ОРК', 'pretension_executor_not_staff')`,
      [dismissTaskId, 882099],
    );
    await openAdminTask(db, "ork_review", String(dismissTaskId), "Б24 dismiss", "Шаг", "/ork/claims", "ork");
    const dismissAdminTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE dedupe_key = $1`, [String(dismissTaskId)])
    ).rows[0]!.id;

    const dismissRes = await request(app)
      .post(`/api/admin/tasks/${dismissAdminTask}/actions/not_claim`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(dismissRes.status, 200);
    assert.equal(dismissRes.body.closed, true);
    assert.equal(dismissRes.body.result_text, "Не претензия");
    const dismissedQueue = await db.query<{ resolution: string }>(
      `SELECT resolution FROM ork_b24_review_queue WHERE b24_task_id = $1`,
      [dismissTaskId],
    );
    assert.equal(dismissedQueue.rows[0]?.resolution, "ignored");

    const mgrForbidden = await request(app)
      .post(`/api/admin/tasks/${ineligibleAdminTask}/actions/not_claim`)
      .set(headers(managerCookie))
      .send({});
    assert.equal(mgrForbidden.status, 403);

    setOrkB24TransportForTests(undefined);
  });

  it("ork_review eligibility uses current B24 responsible, not stale queue", async () => {
    const db = getPool()!;
    const staffB24 = 882010;
    const outsiderB24 = 882099;
    const staffUser = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: "ork-review-b24-sync@test.local",
      password: PASSWORD,
      fullName: "Облучкова Катерина",
      role: "manager",
      status: "active",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', $2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id = $2, active = TRUE`,
      [staffUser.id, staffB24],
    );

    const staleToStaffTaskId = 902200;
    const staffToStaleTaskId = 902201;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, $2, $3, 'Лягушина (устар.)', 'pretension_executor_not_staff'),
              ($4, $5, $6, 'Облучкова (устар.)', 'pretension_executor_not_staff')`,
      [staleToStaffTaskId, "ПРЕТЕНЗ смена исполнителя", outsiderB24, staffToStaleTaskId, "ПРЕТЕНЗ обратный случай", staffB24],
    );
    await openAdminTask(db, "ork_review", String(staleToStaffTaskId), "Б24 sync", "Шаг", "/ork/claims", "ork");
    await openAdminTask(db, "ork_review", String(staffToStaleTaskId), "Б24 sync обратный", "Шаг", "/ork/claims", "ork");
    const staleAdminTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE dedupe_key = $1`, [String(staleToStaffTaskId)])
    ).rows[0]!.id;
    const reverseAdminTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE dedupe_key = $1`, [String(staffToStaleTaskId)])
    ).rows[0]!.id;

    const noResponsibleTaskId = 902202;
    await db.query(
      `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
       VALUES ($1, $2, $3, 'Кто-то', 'pretension_executor_not_staff')`,
      [noResponsibleTaskId, "ПРЕТЕНЗ без исполнителя в Б24", staffB24],
    );
    await openAdminTask(db, "ork_review", String(noResponsibleTaskId), "Б24 без исполнителя", "Шаг", "/ork/claims", "ork");
    const noResponsibleAdminTask = (
      await db.query<{ id: string }>(`SELECT id::text FROM admin_tasks WHERE dedupe_key = $1`, [String(noResponsibleTaskId)])
    ).rows[0]!.id;

    const b24Tasks: Record<number, { title: string; responsibleId: number | null }> = {
      [staleToStaffTaskId]: { title: "ПРЕТЕНЗ смена исполнителя", responsibleId: staffB24 },
      [staffToStaleTaskId]: { title: "ПРЕТЕНЗ обратный случай", responsibleId: outsiderB24 },
      [noResponsibleTaskId]: { title: "ПРЕТЕНЗ без исполнителя в Б24", responsibleId: null },
    };
    const b24Users: Record<number, string> = {
      [staffB24]: "Облучкова Катерина",
      [outsiderB24]: "Лягушина И.",
    };

    setOrkB24TransportForTests(async (method, body) => {
      if (method === "tasks.task.get") {
        const taskId = Number((body as { taskId?: number }).taskId);
        const t = b24Tasks[taskId];
        if (!t) return { ok: false, code: "NOT_FOUND", message: "missing", retryable: false };
        const task: Record<string, string> = {
          ID: String(taskId),
          TITLE: t.title,
          CREATED_DATE: "2026-12-10T12:00:00+03:00",
        };
        if (t.responsibleId != null) {
          task.RESPONSIBLE_ID = String(t.responsibleId);
        }
        return {
          ok: true,
          result: { task },
          next: null,
          total: null,
        };
      }
      if (method === "user.get") {
        const id = Number((body as { id?: number }).id);
        const name = b24Users[id];
        if (!name) return { ok: false, code: "NOT_FOUND", message: "user", retryable: false };
        const parts = name.split(" ");
        return {
          ok: true,
          result: [{ ID: String(id), LAST_NAME: parts[0] ?? "", NAME: parts[1] ?? "" }],
          next: null,
          total: null,
        };
      }
      return { ok: false, code: "NOT_FOUND", message: "method", retryable: false };
    });
    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));

    const ctxStale = await request(app)
      .get(`/api/admin/tasks/${staleAdminTask}/context`)
      .set(headers(adminCookie));
    assert.equal(ctxStale.status, 200);
    assert.ok(ctxStale.body.context.actions.some((a: { code: string }) => a.code === "create_claim"));
    const executorFact = ctxStale.body.context.facts.find((f: { label: string }) => f.label === "Исполнитель");
    assert.equal(executorFact?.value, "Облучкова Катерина");
    const causeStale = ctxStale.body.context.facts.find((f: { label: string }) => f.label === "Причина");
    assert.equal(causeStale?.value, "Задача похожа на претензию, исполнитель из штата ОРК");
    assert.ok(!causeStale?.value.toLowerCase().includes("не из штата"));
    assert.ok(!ctxStale.body.context.facts.some((f: { label: string }) => f.label === "Создать рекламацию нельзя"));
    const synced = await db.query<{ responsible_b24_id: string; responsible_name: string }>(
      `SELECT responsible_b24_id::text, responsible_name FROM ork_b24_review_queue WHERE b24_task_id = $1`,
      [staleToStaffTaskId],
    );
    assert.equal(Number(synced.rows[0]?.responsible_b24_id), staffB24);
    assert.equal(synced.rows[0]?.responsible_name, "Облучкова Катерина");

    const createRes = await request(app)
      .post(`/api/admin/tasks/${staleAdminTask}/actions/create_claim`)
      .set(headers(adminCookie))
      .send({});
    assert.equal(createRes.status, 200);
    assert.equal(createRes.body.closed, true);

    const ctxReverse = await request(app)
      .get(`/api/admin/tasks/${reverseAdminTask}/context`)
      .set(headers(adminCookie));
    assert.equal(ctxReverse.status, 200);
    assert.ok(!ctxReverse.body.context.actions.some((a: { code: string }) => a.code === "create_claim"));
    const causeReverse = ctxReverse.body.context.facts.find((f: { label: string }) => f.label === "Причина");
    assert.equal(causeReverse?.value, "Исполнитель не из штата ОРК");
    assert.ok(
      ctxReverse.body.context.facts.some(
        (f: { label: string; value: string }) =>
          f.label === "Создать рекламацию нельзя" && f.value.includes("сотрудников ОРК"),
      ),
    );
    const reverseExecutor = ctxReverse.body.context.facts.find((f: { label: string }) => f.label === "Исполнитель");
    assert.equal(reverseExecutor?.value, "Лягушина И.");

    const ctxNoResp = await request(app)
      .get(`/api/admin/tasks/${noResponsibleAdminTask}/context`)
      .set(headers(adminCookie));
    assert.equal(ctxNoResp.status, 200);
    assert.ok(!ctxNoResp.body.context.actions.some((a: { code: string }) => a.code === "create_claim"));
    const causeNoResp = ctxNoResp.body.context.facts.find((f: { label: string }) => f.label === "Причина");
    assert.equal(causeNoResp?.value, "Исполнитель задачи не указан");
    assert.ok(!ctxNoResp.body.context.facts.some((f: { label: string }) => f.label === "Создать рекламацию нельзя"));

    setOrkB24TransportForTests(undefined);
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