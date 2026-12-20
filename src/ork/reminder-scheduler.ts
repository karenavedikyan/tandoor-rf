import type { Pool, PoolClient } from "pg";
import { onOrkApprovalOverdue, onOrkQuestionWaitingEscalation } from "../admin-tasks/hooks";
import { ORK_QUESTION_ESCALATE_MINUTES, ORK_QUESTION_REMIND_MINUTES } from "./agent-questions/constants";
import { addWorkMinutes } from "./agent-questions-work-deadline";
import { enqueueAgentQuestionReminderMessenger } from "./messenger/question-delivery";
import { isWithinWorkHours, loadUserWorkSettings } from "./work-settings";
import { apiApproverRole } from "./approver-role";
import { buildDeliveryId, enqueueAgentEvent } from "./agent-webhook";
import { maybeSendAdminCopy } from "./admin-copy";
import { loadOrkConfig } from "./config";
import { redactPersonalData, toMskIso } from "./format";
import {
  ORK_OVERDUE_REMINDER_INTERVAL_MS,
  ORK_PRE_DUE_LEAD_MS,
  isWithinOrkReminderHours,
  overdueReminderDue,
} from "./reminder-hours";
import { enqueueApprovalReminderMessenger } from "./reminder-messenger";
import { loadOrkSettings, type OrkSettings } from "./service";
import { archiveExpiredKbEntries } from "../kb/service";

type ReminderType = "pre_due" | "overdue";

type ApproverRow = {
  user_id: string;
  ork_role: string | null;
  lk_role: string;
};

type ApprovalRow = {
  id: string;
  claim_id: string;
  claim_b24_task_id: string;
  claim_no: string;
  stage: string;
  question: string;
  due_at: Date;
  test_mode: boolean;
  status: string;
  pre_due_reminded_at: Date | null;
  overdue_webhook_at: Date | null;
  requested_roles: string[];
};

let clockOverride: (() => Date) | undefined;

export function setOrkReminderClockForTests(fn: (() => Date) | undefined): void {
  clockOverride = fn;
}

function nowMs(pool: Pool): Promise<Date> {
  if (clockOverride) return Promise.resolve(clockOverride());
  return pool.query<{ now: Date }>("SELECT NOW() AS now").then((r) => r.rows[0]!.now);
}

function reminderSummary(type: ReminderType, claimNo: string, stage: string): string {
  if (type === "pre_due") {
    return `Напоминание: до срока согласования остался 1 час · №${claimNo} · ${stage}`;
  }
  return `Просрочено согласование · №${claimNo} · ${stage}`;
}

type Db = Pool | PoolClient;

async function pendingRoles(db: Db, approvalId: string): Promise<string[]> {
  const r = await db.query<{ ork_role: string | null; lk_role: string }>(
    `SELECT p.ork_role, u.role AS lk_role FROM ork_approval_approvers aa
       JOIN users u ON u.id = aa.user_id
       LEFT JOIN ork_profiles p ON p.user_id = aa.user_id AND p.active
      WHERE aa.approval_id = $1 AND aa.decision IS NULL AND aa.closed_without_decision = FALSE`,
    [approvalId],
  );
  const roles: string[] = [];
  for (const row of r.rows) {
    const api = apiApproverRole(row.ork_role, row.lk_role);
    if (!roles.includes(api)) roles.push(api);
  }
  return roles;
}

async function pendingApprovers(db: Db, approvalId: string): Promise<ApproverRow[]> {
  const r = await db.query<ApproverRow>(
    `SELECT aa.user_id::text AS user_id, p.ork_role, u.role AS lk_role
       FROM ork_approval_approvers aa
       JOIN users u ON u.id = aa.user_id
       LEFT JOIN ork_profiles p ON p.user_id = aa.user_id AND p.active
      WHERE aa.approval_id = $1 AND aa.decision IS NULL AND aa.closed_without_decision = FALSE`,
    [approvalId],
  );
  return r.rows;
}

async function markApproverReminder(
  client: PoolClient,
  approvalId: string,
  userId: string,
  type: ReminderType,
  at: Date,
): Promise<boolean> {
  if (type === "pre_due") {
    const r = await client.query(
      `INSERT INTO ork_approval_approver_reminders (approval_id, user_id, reminder_type, last_reminded_at)
       VALUES ($1, $2::uuid, 'pre_due', $3) ON CONFLICT DO NOTHING`,
      [approvalId, userId, at],
    );
    return (r.rowCount ?? 0) > 0;
  }
  const r = await client.query(
    `INSERT INTO ork_approval_approver_reminders (approval_id, user_id, reminder_type, last_reminded_at)
     VALUES ($1, $2::uuid, 'overdue', $3)
     ON CONFLICT (approval_id, user_id, reminder_type) DO UPDATE SET last_reminded_at = EXCLUDED.last_reminded_at
     WHERE ork_approval_approver_reminders.last_reminded_at
       <= EXCLUDED.last_reminded_at - ($4::int * interval '1 millisecond')`,
    [approvalId, userId, at, ORK_OVERDUE_REMINDER_INTERVAL_MS],
  );
  return (r.rowCount ?? 0) > 0;
}

async function tryMarkPreDueApproval(client: PoolClient, approvalId: string, at: Date): Promise<boolean> {
  const r = await client.query(
    `UPDATE ork_approvals SET pre_due_reminded_at = $2, updated_at = NOW()
      WHERE id = $1 AND pre_due_reminded_at IS NULL`,
    [approvalId, at],
  );
  return (r.rowCount ?? 0) > 0;
}

type ReminderSendJob = {
  approval: ApprovalRow;
  approver: ApproverRow;
  type: ReminderType;
  at: Date;
};

async function deliverApproverReminder(pool: Pool, job: ReminderSendJob, settings: OrkSettings): Promise<void> {
  const { approval, approver, type, at } = job;
  const effectiveTest = approval.test_mode || settings.globalTestMode;
  const summary = redactPersonalData(reminderSummary(type, approval.claim_no, approval.stage));
  await pool.query(
    `INSERT INTO ork_approver_reminder_inbox (user_id, approval_id, claim_id, reminder_type, summary)
     VALUES ($1::uuid, $2, $3::uuid, $4, $5)`,
    [approver.user_id, approval.id, approval.claim_id, type, summary.slice(0, 500)],
  );
  const suffix = type === "pre_due" ? "once" : String(Math.floor(at.getTime() / ORK_OVERDUE_REMINDER_INTERVAL_MS));
  await enqueueApprovalReminderMessenger(pool, {
    approvalId: approval.id,
    approverUserId: approver.user_id,
    reminderType: type,
    idempotencySuffix: suffix,
  });
  if (type === "overdue") {
    await maybeSendAdminCopy(pool, {
      kind: "approval_overdue",
      approvalId: approval.id,
      claimId: approval.claim_id,
      testMode: effectiveTest,
      text: `Для сведения: просрочено согласование · №${approval.claim_no}\n${approval.question}`,
    });
  }
}

async function maybeEnqueueOverdueWebhook(
  client: PoolClient,
  approval: ApprovalRow,
  settings: OrkSettings,
): Promise<void> {
  if (approval.overdue_webhook_at) return;
  const config = loadOrkConfig();
  if (!config.agentWebhookUrl) return;
  const roles = await pendingRoles(client, approval.id);
  const dueIso = toMskIso(approval.due_at);
  const payload = {
    event: "approval.overdue",
    approval_id: approval.id,
    claim_b24_task_id: Number(approval.claim_b24_task_id),
    stage: approval.stage,
    due_at: dueIso,
    pending_roles: roles,
    test_mode: approval.test_mode || settings.globalTestMode,
  };
  const deliveryId = buildDeliveryId(approval.id, "overdue");
  const inserted = await enqueueAgentEvent(client, deliveryId, "approval.overdue", payload);
  if (inserted !== null) {
    await client.query(
      `UPDATE ork_approvals SET overdue_webhook_at = NOW(), updated_at = NOW() WHERE id = $1 AND overdue_webhook_at IS NULL`,
      [approval.id],
    );
    const claim = await client.query<{ claim_no: string; id: string }>(
      `SELECT claim_no, id::text FROM ork_claims WHERE id = $1::uuid`,
      [approval.claim_id],
    );
    const c = claim.rows[0];
    if (c) {
      await onOrkApprovalOverdue(client, approval.id, c.claim_no, c.id);
    }
  } else {
    const exists = await client.query(
      `SELECT 1 FROM ork_agent_webhook_outbox WHERE delivery_id = $1`,
      [deliveryId],
    );
    if (exists.rowCount) {
      await client.query(
        `UPDATE ork_approvals SET overdue_webhook_at = COALESCE(overdue_webhook_at, NOW()), updated_at = NOW() WHERE id = $1`,
        [approval.id],
      );
      const claim = await client.query<{ claim_no: string; id: string }>(
        `SELECT claim_no, id::text FROM ork_claims WHERE id = $1::uuid`,
        [approval.claim_id],
      );
      const c = claim.rows[0];
      if (c) {
        await onOrkApprovalOverdue(client, approval.id, c.claim_no, c.id);
      }
    }
  }
}

export type ReminderRunStats = { preDue: number; overdue: number; webhooks: number };

export async function runOrkApprovalRemindersOnce(pool: Pool): Promise<ReminderRunStats> {
  const config = loadOrkConfig();
  if (!config.enabled) return { preDue: 0, overdue: 0, webhooks: 0 };
  const now = await nowMs(pool);
  const settings = await loadOrkSettings(pool);
  const stats: ReminderRunStats = { preDue: 0, overdue: 0, webhooks: 0 };

  const candidates = await pool.query<ApprovalRow>(
    `SELECT a.id, a.claim_id::text AS claim_id, c.b24_task_id::text AS claim_b24_task_id, c.claim_no,
            a.stage, a.question, a.due_at, a.test_mode, a.status, a.pre_due_reminded_at, a.overdue_webhook_at,
            a.requested_roles
       FROM ork_approvals a
       JOIN ork_claims c ON c.id = a.claim_id
      WHERE a.status = 'pending' AND a.due_at IS NOT NULL
        AND c.archived_at IS NULL AND c.deleted_at IS NULL
        AND (
          (a.due_at > $1::timestamptz AND a.due_at <= $1::timestamptz + ($2::bigint * interval '1 millisecond') AND a.pre_due_reminded_at IS NULL)
          OR a.due_at <= $1::timestamptz
        )`,
    [now, ORK_PRE_DUE_LEAD_MS],
  );

  for (const approval of candidates.rows) {
    const sendJobs: ReminderSendJob[] = [];
    let firedWebhook = false;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query<ApprovalRow>(
        `SELECT a.id, a.claim_id::text AS claim_id, c.b24_task_id::text AS claim_b24_task_id, c.claim_no,
                a.stage, a.question, a.due_at, a.test_mode, a.status, a.pre_due_reminded_at, a.overdue_webhook_at,
                a.requested_roles
           FROM ork_approvals a
           JOIN ork_claims c ON c.id = a.claim_id
          WHERE a.id = $1 AND a.status = 'pending'
            AND c.archived_at IS NULL AND c.deleted_at IS NULL
          FOR UPDATE`,
        [approval.id],
      );
      const row = locked.rows[0];
      if (!row || row.status !== "pending") {
        await client.query("ROLLBACK");
        continue;
      }
      const approvers = await pendingApprovers(client, row.id);
      if (!approvers.length) {
        await client.query("COMMIT");
        continue;
      }

      const dueMs = row.due_at.getTime();
      const nowMsVal = now.getTime();

      if (dueMs > nowMsVal && dueMs <= nowMsVal + ORK_PRE_DUE_LEAD_MS && !row.pre_due_reminded_at) {
        const claimed = await tryMarkPreDueApproval(client, row.id, now);
        if (claimed) {
          for (const ap of approvers) {
            const marked = await markApproverReminder(client, row.id, ap.user_id, "pre_due", now);
            if (!marked) continue;
            sendJobs.push({ approval: row, approver: ap, type: "pre_due", at: now });
            stats.preDue += 1;
          }
        }
      }

      if (dueMs <= nowMsVal) {
        if (!row.overdue_webhook_at) {
          await maybeEnqueueOverdueWebhook(client, row, settings);
          firedWebhook = true;
        }
        if (isWithinOrkReminderHours(now)) {
          for (const ap of approvers) {
            const last = await client.query<{ last_reminded_at: Date | null }>(
              `SELECT last_reminded_at FROM ork_approval_approver_reminders
                WHERE approval_id = $1 AND user_id = $2::uuid AND reminder_type = 'overdue'`,
              [row.id, ap.user_id],
            );
            const lastAt = last.rows[0]?.last_reminded_at ?? null;
            if (!overdueReminderDue(lastAt, now)) continue;
            const marked = await markApproverReminder(client, row.id, ap.user_id, "overdue", now);
            if (!marked) continue;
            sendJobs.push({ approval: row, approver: ap, type: "overdue", at: now });
            stats.overdue += 1;
          }
        }
      }
      await client.query("COMMIT");
      if (firedWebhook) stats.webhooks += 1;
      for (const job of sendJobs) await deliverApproverReminder(pool, job, settings);
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  return stats;
}

export async function runOrkAgentQuestionRemindersOnce(pool: Pool): Promise<{ reminded: number; escalated: number }> {
  const config = loadOrkConfig();
  if (!config.enabled) return { reminded: 0, escalated: 0 };
  const now = await nowMs(pool);
  const stats = { reminded: 0, escalated: 0 };
  const rows = await pool.query<{
    id: string;
    claim_id: string;
    claim_no: string;
    b24_task_id: string;
    addressee_user_id: string;
    created_at: Date;
    reminded_at: Date | null;
    escalated_at: Date | null;
    test_mode: boolean;
  }>(
    `SELECT q.id, q.claim_id::text, c.claim_no, c.b24_task_id::text, q.addressee_user_id::text, q.created_at,
            q.reminded_at, q.escalated_at, q.test_mode
       FROM ork_agent_questions q
       JOIN ork_claims c ON c.id = q.claim_id
      WHERE q.status = 'open' AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL`,
  );
  for (const q of rows.rows) {
    const settings = await loadUserWorkSettings(pool, q.addressee_user_id);
    if (!q.test_mode && !isWithinWorkHours(now, settings.workStart, settings.workEnd)) continue;
    const remindAt = addWorkMinutes(q.created_at, ORK_QUESTION_REMIND_MINUTES, settings.workStart, settings.workEnd);
    const escalateAt = addWorkMinutes(q.created_at, ORK_QUESTION_ESCALATE_MINUTES, settings.workStart, settings.workEnd);
    let didRemind = false;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query<{ reminded_at: Date | null; escalated_at: Date | null }>(
        `SELECT reminded_at, escalated_at FROM ork_agent_questions WHERE id = $1 AND status = 'open' FOR UPDATE`,
        [q.id],
      );
      const row = locked.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        continue;
      }
      if (!row.reminded_at && now.getTime() >= remindAt.getTime()) {
        await client.query(`UPDATE ork_agent_questions SET reminded_at = NOW(), updated_at = NOW() WHERE id = $1`, [q.id]);
        await client.query(
          `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
           VALUES ($1::uuid, 'agent_question_reminded', '', 'Система', $2::jsonb)`,
          [q.claim_id, JSON.stringify({ question_id: q.id })],
        );
        await client.query(
          `INSERT INTO ork_approver_reminder_inbox (user_id, claim_id, reminder_type, summary)
           VALUES ($1::uuid, $2::uuid, 'agent_question', $3)`,
          [q.addressee_user_id, q.claim_id, `Напоминание: ответьте на вопрос агента · №${q.claim_no}`],
        );
        stats.reminded += 1;
        didRemind = true;
      }
      if (!row.escalated_at && now.getTime() >= escalateAt.getTime()) {
        await client.query(`UPDATE ork_agent_questions SET escalated_at = NOW(), updated_at = NOW() WHERE id = $1`, [q.id]);
        await client.query(
          `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
           VALUES ($1::uuid, 'agent_question_escalated', '', 'Система', $2::jsonb)`,
          [q.claim_id, JSON.stringify({ question_id: q.id })],
        );
        await onOrkQuestionWaitingEscalation(client, q.id, q.claim_no, q.claim_id);
        await enqueueAgentEvent(client, buildDeliveryId(q.id, "escalated"), "question.escalated", {
          event: "question.escalated",
          question_id: q.id,
          claim_b24_task_id: Number(q.b24_task_id),
          claim_no: q.claim_no,
        });
        stats.escalated += 1;
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    if (didRemind) {
      await enqueueAgentQuestionReminderMessenger(pool, q.id, `auto:${q.id}`);
    }
  }
  return stats;
}

export function startOrkApprovalReminderWorker(pool: Pool, intervalMs = 60_000): { stop: () => void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void Promise.all([
      runOrkApprovalRemindersOnce(pool),
      runOrkAgentQuestionRemindersOnce(pool),
      archiveExpiredKbEntries(pool).catch(() => 0),
    ])
      .catch(() => console.error("ORK approval reminder worker: tick failed"))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}