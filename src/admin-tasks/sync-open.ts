import type { PoolClient } from "pg";
import { openAdminTask } from "./service";

export async function syncOpenAdminTasksFromSources(client: PoolClient): Promise<void> {
  const questions = await client.query<{ id: string }>(
    `SELECT id::text FROM kb_questions WHERE state = 'open' ORDER BY created_at DESC LIMIT 100`,
  );
  for (const q of questions.rows) {
    await openAdminTask(
      client,
      "kb_question",
      q.id,
      "Библиотекарь ждёт ответа",
      "Откройте «На согласование» и выберите вариант",
      "/kb/review",
      "kb",
    );
  }

  const drafts = await client.query<{ id: string; title: string }>(
    `SELECT id::text, title FROM kb_entries WHERE status IN ('draft', 'review') ORDER BY updated_at DESC LIMIT 200`,
  );
  for (const e of drafts.rows) {
    const label = e.title.trim() ? `Черновик ждёт подтверждения: ${e.title.trim()}` : "Черновик ждёт подтверждения";
    await openAdminTask(client, "kb_draft", e.id, label, "Откройте базу знаний и подтвердите или архивируйте запись", "/kb", "kb");
  }

  const reviews = await client.query<{ b24_task_id: string; title: string }>(
    `SELECT b24_task_id::text, title FROM ork_b24_review_queue WHERE resolved_at IS NULL ORDER BY received_at DESC LIMIT 200`,
  );
  for (const item of reviews.rows) {
    const n = item.b24_task_id;
    await openAdminTask(
      client,
      "ork_review",
      n,
      `Задача Б24 не привязана к рекламации, №${n}`,
      "Разберите задачу и создайте рекламацию или отклоните",
      "/ork/claims",
      "ork",
    );
  }

  const overdue = await client.query<{ id: string; claim_no: string; claim_id: string }>(
    `SELECT a.id, c.claim_no, c.id::text AS claim_id
       FROM ork_approvals a
       JOIN ork_claims c ON c.id = a.claim_id
      WHERE a.status = 'pending' AND a.overdue_webhook_at IS NOT NULL
      ORDER BY a.due_at
      LIMIT 200`,
  );
  for (const row of overdue.rows) {
    await openAdminTask(
      client,
      "ork_overdue",
      row.id,
      `Согласование просрочено, №${row.claim_no}`,
      "Откройте рекламацию и завершите согласование или замените согласующего",
      `/ork/claims/${row.claim_id}`,
      "ork",
    );
  }

  const waitingQuestions = await client.query<{ id: string; claim_no: string; claim_id: string }>(
    `SELECT q.id, c.claim_no, c.id::text AS claim_id
       FROM ork_agent_questions q
       JOIN ork_claims c ON c.id = q.claim_id
      WHERE q.status = 'open' AND q.escalated_at IS NOT NULL
        AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL
      ORDER BY q.escalated_at DESC
      LIMIT 200`,
  );
  for (const row of waitingQuestions.rows) {
    await openAdminTask(
      client,
      "ork_question",
      row.id,
      `Агент ждёт ответа, №${row.claim_no}`,
      "Откройте рекламацию и ответьте на вопрос агента или передайте его другому сотруднику",
      `/ork/claims/${row.claim_id}`,
      "ork",
    );
  }

  const failedWebhook = await client.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_agent_webhook_outbox WHERE status = 'failed'`,
  );
  if (Number(failedWebhook.rows[0]?.n ?? 0) > 0) {
    await openAdminTask(
      client,
      "ork_delivery",
      "agents",
      "Агент ОРК не получает события",
      "Откройте раздел «Агенты» и проверьте доставку событий",
      "/ork/agents",
      "ork",
    );
  }

  const staleInvites = await client.query<{ id: string }>(
    `SELECT id::text FROM users
      WHERE status = 'invited' AND created_at <= NOW() - INTERVAL '3 days'
      ORDER BY created_at
      LIMIT 200`,
  );
  for (const u of staleInvites.rows) {
    await openAdminTask(
      client,
      "access_invite",
      u.id,
      "Приглашение сотрудника не использовано",
      "Откройте настройку доступа и выдайте новое приглашение или отключите учётную запись",
      "/admin/access",
      "access",
    );
  }
}