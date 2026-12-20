import type { Pool } from "pg";
import { onOrkB24ReviewResolved } from "../../admin-tasks/hooks";
import { deliverSoon } from "../agent-webhook";
import { writeOrkAudit, type OrkAuditEntry } from "../audit";
import { OrkError } from "../service";
import { createAutoClaimFromB24Task } from "./process";
import { assessB24AutoClaimEligibility, orkErrorForIneligibleAutoClaim } from "./review-eligibility";
import { fetchB24Task } from "./task-fetch";

function auditChannelForAdminAction(doneChannel: string): OrkAuditEntry["channel"] {
  if (doneChannel === "max") return "max_in";
  if (doneChannel === "telegram") return "telegram_in";
  return "lk";
}

async function loadOpenReviewRow(pool: Pool, taskId: number): Promise<{ b24_task_id: number }> {
  const r = await pool.query<{ b24_task_id: string }>(
    `SELECT b24_task_id::text FROM ork_b24_review_queue
      WHERE b24_task_id = $1 AND resolved_at IS NULL`,
    [taskId],
  );
  if (!r.rows[0]) throw new OrkError(404, "NOT_FOUND", "Открытая запись очереди разбора не найдена.");
  return { b24_task_id: taskId };
}

async function assertNoExistingClaim(pool: Pool, taskId: number): Promise<void> {
  const existing = await pool.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
  if (existing.rows[0]) {
    throw new OrkError(409, "CLAIM_EXISTS", "По этой задаче Б24 рекламация уже создана.");
  }
}

export async function reprocessB24ReviewQueueTask(
  pool: Pool,
  taskId: number,
  actorUserId: string,
  doneChannel: string = "lk",
): Promise<{ claim_id: string }> {
  await assertNoExistingClaim(pool, taskId);
  await loadOpenReviewRow(pool, taskId);

  const task = await fetchB24Task(pool, taskId);
  if (!task) throw new OrkError(409, "B24_TASK_UNAVAILABLE", "Не удалось прочитать задачу в Битрикс24.");

  const eligibility = await assessB24AutoClaimEligibility(pool, {
    title: task.title,
    responsibleB24Id: task.responsibleId,
  });
  if (!eligibility.eligible) {
    throw orkErrorForIneligibleAutoClaim(eligibility);
  }

  const created = await createAutoClaimFromB24Task(pool, taskId, task, eligibility.staff);
  if (!created) throw new OrkError(409, "CLAIM_EXISTS", "По этой задаче Б24 рекламация уже создана.");

  const resolved = await pool.query(
    `UPDATE ork_b24_review_queue
        SET resolved_at = NOW(), resolved_by = $2::uuid, resolution = 'claim_created'
      WHERE b24_task_id = $1 AND resolved_at IS NULL
      RETURNING b24_task_id`,
    [taskId, actorUserId],
  );
  if (!resolved.rowCount) {
    throw new OrkError(409, "REVIEW_CLOSED", "Запись очереди уже разобрана.");
  }

  await onOrkB24ReviewResolved(pool, taskId);
  if (created.outboxId) deliverSoon(pool, created.outboxId);
  const auditChannel = auditChannelForAdminAction(doneChannel);
  await writeOrkAudit(pool, {
    channel: auditChannel,
    action: "admin.b24_review_reprocess",
    actorUserId,
    target: String(taskId),
    details: { claim_id: created.claimId },
  });
  await writeOrkAudit(pool, {
    channel: auditChannel,
    action: "b24.claim_draft_created",
    target: String(taskId),
    details: { claim_id: created.claimId, via: "b24_review_reprocess" },
  });

  return { claim_id: created.claimId };
}

export async function dismissB24ReviewQueueTask(
  pool: Pool,
  taskId: number,
  actorUserId: string,
  doneChannel: string = "lk",
): Promise<{ ok: true }> {
  await loadOpenReviewRow(pool, taskId);

  const r = await pool.query(
    `UPDATE ork_b24_review_queue
        SET resolved_at = NOW(), resolved_by = $2::uuid, resolution = 'ignored'
      WHERE b24_task_id = $1 AND resolved_at IS NULL
      RETURNING b24_task_id`,
    [taskId, actorUserId],
  );
  if (!r.rowCount) throw new OrkError(409, "REVIEW_CLOSED", "Запись очереди уже разобрана.");

  await onOrkB24ReviewResolved(pool, taskId);
  await writeOrkAudit(pool, {
    channel: auditChannelForAdminAction(doneChannel),
    action: "admin.b24_review_dismiss",
    actorUserId,
    target: String(taskId),
  });
  return { ok: true };
}