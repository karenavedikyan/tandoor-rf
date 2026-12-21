import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";
import { OrkValidationError } from "./validate";
import type { OrkActor } from "./access";
import { canEditOrkClaimSettings } from "./access";
import { withTx } from "./service";
import { assertClaimAllowsApprovalMutation } from "./claim-lifecycle";
import { redactPersonalData, shortPersonName } from "./format";
import { enqueueApprovalMessengerDeliveries } from "./messenger/delivery";
import { editApprovalMessengerDeliveries } from "./messenger/edit-deliveries";
import { listAgentQuestionAssignees } from "./agent-questions-lk";
import { enqueueApprovalReminderMessenger } from "./reminder-messenger";
import { loadOrkSettings } from "./service";
const MANUAL_APPROVAL_REMIND_COOLDOWN_MS = 10 * 60 * 1000;

type Db = Pool | PoolClient;

export type ApprovalReassignBody =
  | { user_id: string; return_to_self?: false }
  | { return_to_self: true; user_id?: undefined };

async function isAssigneeEligible(db: Db, userId: string): Promise<boolean> {
  const list = await listAgentQuestionAssignees(db);
  return list.some((x) => x.user_id === userId);
}

export async function canReassignApproval(
  db: Db,
  approvalId: string,
  actor: OrkActor,
): Promise<{ allowed: boolean; pendingUserId: string | null; handedOffBy: string | null }> {
  const head = await db.query<{
    status: string;
    claim_id: string;
  }>(`SELECT status, claim_id::text FROM ork_approvals WHERE id = $1`, [approvalId]);
  const row = head.rows[0];
  if (!row || row.status !== "pending") {
    return { allowed: false, pendingUserId: null, handedOffBy: null };
  }
  const pending = await db.query<{ user_id: string; handed_off_by: string | null }>(
    `SELECT aa.user_id::text, aa.handed_off_by::text
       FROM ork_approval_approvers aa
      WHERE aa.approval_id = $1 AND aa.decision IS NULL AND NOT aa.closed_without_decision
      ORDER BY aa.approver_slot, aa.created_at`,
    [approvalId],
  );
  const open = pending.rows.filter((p) => p.user_id);
  if (!open.length) return { allowed: false, pendingUserId: null, handedOffBy: null };
  const currentId = open[0]!.user_id;
  const handedOffBy = open[0]!.handed_off_by;
  if (actor.lkRole === "admin" || actor.lkRole === "director" || canEditOrkClaimSettings(actor)) {
    return { allowed: true, pendingUserId: currentId, handedOffBy };
  }
  if (actor.userId === currentId) {
    return { allowed: true, pendingUserId: currentId, handedOffBy };
  }
  if (handedOffBy && actor.userId === handedOffBy) {
    return { allowed: true, pendingUserId: currentId, handedOffBy };
  }
  const dep = await db.query(
    `SELECT 1 FROM user_work_settings ws WHERE ws.user_id = $1::uuid AND ws.absent AND ws.deputy_user_id = $2::uuid`,
    [currentId, actor.userId],
  );
  if ((dep.rowCount ?? 0) > 0) {
    return { allowed: true, pendingUserId: currentId, handedOffBy };
  }
  return { allowed: false, pendingUserId: currentId, handedOffBy };
}

export async function reassignPendingApproval(
  pool: Pool,
  approvalId: string,
  actor: OrkActor,
  body: ApprovalReassignBody,
): Promise<{ message: string }> {
  const messenger: { fromUserId: string; toUserId: string; message: string } | null = await withTx(pool, async (db) => {
    const ar = await db.query<{
      id: string;
      claim_id: string;
      status: string;
      question: string;
      stage: string;
    }>(
      `SELECT id, claim_id::text, status, question, stage FROM ork_approvals WHERE id = $1 FOR UPDATE`,
      [approvalId],
    );
    const approval = ar.rows[0];
    if (!approval) throw new OrkError(404, "NOT_FOUND", "Согласование не найдено.");
    await assertClaimAllowsApprovalMutation(db, approval.claim_id);
    if (approval.status !== "pending") {
      throw new OrkError(409, "ALREADY_DECIDED", "Решение по согласованию уже принято.");
    }

    const access = await canReassignApproval(db, approvalId, actor);
    if (!access.allowed) throw new OrkError(403, "FORBIDDEN", "Нет прав передать согласование.");

    const pendingRows = await db.query<{
      user_id: string;
      approver_slot: number;
      handed_off_by: string | null;
    }>(
      `SELECT user_id::text, approver_slot, handed_off_by::text
         FROM ork_approval_approvers
        WHERE approval_id = $1 AND decision IS NULL AND NOT closed_without_decision
        ORDER BY approver_slot FOR UPDATE`,
      [approvalId],
    );
    if (!pendingRows.rows.length) {
      throw new OrkError(409, "ALREADY_DECIDED", "Некому передавать: согласование уже завершено.");
    }

    const current = pendingRows.rows[0]!;
    const returnToSelf = Boolean(body.return_to_self);
    let targetUserId: string;
    if (returnToSelf) {
      if (!current.handed_off_by || actor.userId !== current.handed_off_by) {
        if (!(actor.lkRole === "admin" || canEditOrkClaimSettings(actor))) {
          throw new OrkError(403, "FORBIDDEN", "Вернуть может только тот, кто передал.");
        }
      }
      if (!current.handed_off_by) {
        throw new OrkValidationError("Согласование никто не передавал.");
      }
      targetUserId = current.handed_off_by;
      if (targetUserId === current.user_id) {
        throw new OrkValidationError("Согласование уже у вас.");
      }
    } else {
      targetUserId = String(body.user_id || "").trim();
      if (!targetUserId) throw new OrkValidationError("Выберите сотрудника.");
      if (targetUserId === current.user_id) {
        throw new OrkValidationError("Выберите другого сотрудника.");
      }
      if (targetUserId === actor.userId && actor.userId !== current.user_id) {
        throw new OrkValidationError("Выберите другого сотрудника.");
      }
      if (!(await isAssigneeEligible(db, targetUserId))) {
        throw new OrkError(422, "VALIDATION_ERROR", "Сотрудник недоступен для этой рекламации.");
      }
    }

    const toName = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid AND status = 'active'`, [
      targetUserId,
    ]);
    if (!toName.rowCount) throw new OrkError(422, "VALIDATION_ERROR", "Сотрудник недоступен.");
    const slot = current.approver_slot;
    const fromUserId = current.user_id;
    const handedOffBy = returnToSelf ? null : actor.userId;

    await db.query(
      `UPDATE ork_approval_approvers SET closed_without_decision = TRUE, closed_note = $3
        WHERE approval_id = $1 AND user_id = $2::uuid AND decision IS NULL`,
      [approvalId, fromUserId, returnToSelf ? `Возврат: ${shortPersonName(toName.rows[0]!.full_name)}` : `Передано: ${shortPersonName(toName.rows[0]!.full_name)}`],
    );

    const prof = await db.query<{ ork_role: string | null }>(
      `SELECT p.ork_role FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active WHERE u.id=$1::uuid`,
      [targetUserId],
    );
    const prev = await db.query(
      `SELECT 1 FROM ork_approval_approvers WHERE approval_id = $1 AND user_id = $2::uuid`,
      [approvalId, targetUserId],
    );
    if (prev.rowCount) {
      await db.query(
        `UPDATE ork_approval_approvers SET
           approver_slot = $3, decision = NULL, comment = NULL, edited_draft_text = NULL,
           channel = NULL, decided_at = NULL, closed_without_decision = FALSE, closed_note = NULL,
           handed_off_by = $4, handed_off_at = CASE WHEN $4::uuid IS NULL THEN NULL ELSE NOW() END,
           max_message_id = NULL, max_delivery_status = 'not_sent'
         WHERE approval_id = $1 AND user_id = $2::uuid`,
        [approvalId, targetUserId, slot, handedOffBy],
      );
    } else {
      await db.query(
        `INSERT INTO ork_approval_approvers
           (approval_id, user_id, ork_role, reason, approver_slot, handed_off_by, handed_off_at)
         VALUES ($1, $2::uuid, $3, 'requested', $4, $5, CASE WHEN $5::uuid IS NULL THEN NULL ELSE NOW() END)`,
        [approvalId, targetUserId, prof.rows[0]?.ork_role ?? null, slot, handedOffBy],
      );
    }

    const eventKind = returnToSelf ? "approval_handoff_returned" : "approval_handed_off";
    const eventText = returnToSelf
      ? `Согласование возвращено: ${shortPersonName(toName.rows[0]!.full_name)}`
      : `Согласование передано: ${shortPersonName(toName.rows[0]!.full_name)}`;
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, $2, $3, $4, $5::uuid, $6, $7::jsonb)`,
      [
        approval.claim_id,
        eventKind,
        eventText,
        approvalId,
        actor.userId,
        actor.fullName,
        JSON.stringify({ from_user_id: fromUserId, to_user_id: targetUserId }),
      ],
    );

    return { fromUserId, toUserId: targetUserId, message: returnToSelf
        ? `Согласование возвращено ${shortPersonName(toName.rows[0]!.full_name)}.`
        : `Согласование передано ${shortPersonName(toName.rows[0]!.full_name)}.` };
  });
  if (messenger) {
    await editApprovalMessengerDeliveries(pool, approvalId, (uid) =>
      uid === messenger.fromUserId ? "Запрос переназначен другому согласующему." : null,
    );
    await enqueueApprovalMessengerDeliveries(pool, approvalId, new Set([messenger.toUserId]));
  }
  return { message: messenger?.message ?? "Готово." };
}

export async function remindPendingApprovalManual(
  pool: Pool,
  approvalId: string,
  actor: OrkActor,
): Promise<{ message: string }> {
  const access = await canReassignApproval(pool, approvalId, actor);
  if (!access.allowed || !access.pendingUserId) {
    throw new OrkError(403, "FORBIDDEN", "Нет прав отправить напоминание.");
  }
  if (actor.userId === access.pendingUserId) {
    throw new OrkError(403, "FORBIDDEN", "Согласующему не нужно напоминать себе.");
  }
  const head = await pool.query<{
    status: string;
    claim_id: string;
    claim_no: string;
    stage: string;
    test_mode: boolean;
  }>(
    `SELECT a.status, a.claim_id::text, c.claim_no, a.stage, c.test_mode
       FROM ork_approvals a JOIN ork_claims c ON c.id = a.claim_id
      WHERE a.id = $1`,
    [approvalId],
  );
  const approval = head.rows[0];
  if (!approval || approval.status !== "pending") {
    throw new OrkError(409, "ALREADY_DECIDED", "Решение по согласованию уже принято.");
  }
  const last = await pool.query<{ last: Date | null }>(
    `SELECT MAX(created_at) AS last FROM ork_claim_events
      WHERE approval_id = $1 AND kind = 'approval_reminded_manual'`,
    [approvalId],
  );
  const lastAt = last.rows[0]?.last;
  if (lastAt && Date.now() - lastAt.getTime() < MANUAL_APPROVAL_REMIND_COOLDOWN_MS) {
    throw new OrkError(429, "RATE_LIMIT", "Напоминание можно отправить не чаще одного раза в 10 минут.");
  }
  const settings = await loadOrkSettings(pool);
  const summary = redactPersonalData(`Напоминание · согласование №${approval.claim_no} · ${approval.stage}`);
  await pool.query(
    `INSERT INTO ork_approver_reminder_inbox (user_id, approval_id, claim_id, reminder_type, summary)
     VALUES ($1::uuid, $2, $3::uuid, 'overdue', $4)`,
    [access.pendingUserId, approvalId, approval.claim_id, summary.slice(0, 500)],
  );
  await enqueueApprovalReminderMessenger(pool, {
    approvalId,
    approverUserId: access.pendingUserId,
    reminderType: "overdue",
    idempotencySuffix: `manual:${actor.userId}:${Date.now()}`,
  });
  await pool.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_user_id, actor_label, payload)
     VALUES ($1::uuid, 'approval_reminded_manual', 'Напоминание вручную', $2, $3::uuid, $4, $5::jsonb)`,
    [
      approval.claim_id,
      approvalId,
      actor.userId,
      actor.fullName,
      JSON.stringify({ approver_user_id: access.pendingUserId, manual: true }),
    ],
  );
  return { message: "Напоминание отправлено." };
}