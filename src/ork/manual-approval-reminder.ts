import type { Pool } from "pg";
import { OrkError } from "./errors";
import { isWithinOrkReminderHours } from "./reminder-hours";
import { deliverApproverReminder, markApproverReminder, orkReminderNow } from "./reminder-scheduler";
import { loadOrkSettings } from "./service";

const ADMIN_APPROVAL_REMINDER_MIN_MS = 60 * 60 * 1000;

export async function sendManualOverdueApprovalReminders(pool: Pool, approvalId: string): Promise<{ sent: number }> {
  const now = await orkReminderNow(pool);
  if (!isWithinOrkReminderHours(now)) {
    throw new OrkError(409, "OUTSIDE_REMINDER_HOURS", "Напоминания отправляются с 09:00 до 19:00 по Москве.");
  }

  const approvalRow = await pool.query<{
    id: string;
    claim_id: string;
    claim_b24_task_id: string;
    claim_no: string;
    stage: string;
    question: string;
    due_at: Date;
    test_mode: boolean;
    status: string;
  }>(
    `SELECT a.id, a.claim_id::text, c.b24_task_id::text AS claim_b24_task_id, c.claim_no, a.stage, a.question, a.due_at,
            a.test_mode, a.status
       FROM ork_approvals a
       JOIN ork_claims c ON c.id = a.claim_id
      WHERE a.id = $1`,
    [approvalId],
  );
  const approval = approvalRow.rows[0];
  if (!approval) throw new OrkError(404, "NOT_FOUND", "Согласование не найдено.");
  if (approval.status !== "pending") {
    throw new OrkError(409, "CONFLICT", "Согласование уже завершено.");
  }
  if (approval.due_at.getTime() > now.getTime()) {
    throw new OrkError(409, "NOT_OVERDUE", "Срок согласования ещё не истёк.");
  }

  const lastAny = await pool.query<{ last_reminded_at: Date | null }>(
    `SELECT MAX(last_reminded_at) AS last_reminded_at FROM ork_approval_approver_reminders
      WHERE approval_id = $1 AND reminder_type = 'overdue'`,
    [approvalId],
  );
  const lastAt = lastAny.rows[0]?.last_reminded_at ?? null;
  if (lastAt && now.getTime() - lastAt.getTime() < ADMIN_APPROVAL_REMINDER_MIN_MS) {
    throw new OrkError(429, "RATE_LIMITED", "Напоминание по этому согласованию уже отправлялось менее часа назад.");
  }

  const settings = await loadOrkSettings(pool);
  const approvers = await pool.query<{ user_id: string; ork_role: string | null; lk_role: string }>(
    `SELECT aa.user_id::text AS user_id, p.ork_role, u.role AS lk_role
       FROM ork_approval_approvers aa
       JOIN users u ON u.id = aa.user_id
       LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active
      WHERE aa.approval_id = $1 AND aa.decision IS NULL AND aa.closed_without_decision = FALSE`,
    [approvalId],
  );
  if (!approvers.rows.length) throw new OrkError(409, "NO_APPROVERS", "Нет ожидающих согласующих.");

  let sent = 0;
  const client = await pool.connect();
  try {
    for (const ap of approvers.rows) {
      await client.query("BEGIN");
      const marked = await markApproverReminder(client, approvalId, ap.user_id, "overdue", now);
      if (marked) {
        await deliverApproverReminder(
          pool,
          {
            approval: {
              id: approval.id,
              claim_id: approval.claim_id,
              claim_b24_task_id: approval.claim_b24_task_id,
              claim_no: approval.claim_no,
              stage: approval.stage,
              question: approval.question,
              due_at: approval.due_at,
              test_mode: approval.test_mode,
              status: approval.status,
              pre_due_reminded_at: null,
              overdue_webhook_at: null,
              requested_roles: [],
            },
            approver: { user_id: ap.user_id, ork_role: ap.ork_role, lk_role: ap.lk_role },
            type: "overdue",
            at: now,
          },
          settings,
        );
        sent += 1;
      }
      await client.query("COMMIT");
    }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }

  if (sent === 0) {
    throw new OrkError(409, "RATE_LIMITED", "Напоминание не отправлено: сработало ограничение частоты.");
  }
  return { sent };
}