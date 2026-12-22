import type { Pool, PoolClient } from "pg";
import { onOrkB24ReviewQueued, onOrkB24ReviewResolved } from "../../admin-tasks/hooks";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "../agent-webhook";
import { claimLkUrl, loadOrkSettings, withTx } from "../service";
import { toMskIso } from "../format";
import { writeOrkAudit } from "../audit";
import type { ParsedB24Webhook } from "./parse";
import { buildDedupKey, titleHasPretensionMarker } from "./parse";
import { fetchB24Task } from "./task-fetch";
import { fetchB24TaskComment } from "./comments";
import { isOrkStaffB24Responsible } from "./staff";
import type { FetchedB24Task } from "./task-fetch";
import { loadIntakeCoordinatorB24UserId, isOrkAgentB24User } from "../agents-b24-catalog";
import type { B24AutoClaimEligibility } from "./review-eligibility";
import { computeClaimIntake } from "../claim-intake";
import { loadClaimIntakeSource } from "../claim-intake-load";
import { insertB24ClaimAttachments, backfillTaskAttachmentsIfNeeded } from "../claim-attachments";

export async function tryClaimInboundDedup(pool: Pool, parsed: ParsedB24Webhook): Promise<boolean> {
  const key = buildDedupKey(parsed);
  const ins = await pool.query(
    `INSERT INTO ork_b24_inbound_dedup (dedup_key, event_kind, b24_task_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (dedup_key) DO NOTHING
     RETURNING dedup_key`,
    [key, parsed.kind, parsed.taskId],
  );
  return Boolean(ins.rows[0]);
}

async function enqueueReview(
  db: PoolClient,
  task: { taskId: number; title: string; responsibleId: number | null; responsibleName: string },
  reason: string,
): Promise<void> {
  await db.query(
    `INSERT INTO ork_b24_review_queue (b24_task_id, title, responsible_b24_id, responsible_name, reason)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (b24_task_id) DO UPDATE SET
       title = EXCLUDED.title,
       responsible_b24_id = EXCLUDED.responsible_b24_id,
       responsible_name = EXCLUDED.responsible_name,
       reason = EXCLUDED.reason,
       received_at = NOW()
     WHERE ork_b24_review_queue.resolved_at IS NULL`,
    [task.taskId, task.title.slice(0, 500), task.responsibleId, task.responsibleName.slice(0, 200), reason.slice(0, 200)],
  );
  await onOrkB24ReviewQueued(db, task.taskId);
}

function reviewReason(inStaff: boolean, hasPret: boolean): string {
  if (inStaff && !hasPret) return "executor_ok_no_pretension";
  if (!inStaff && hasPret) return "pretension_executor_not_staff";
  return "review";
}

export async function processB24TaskAdded(pool: Pool, taskId: number): Promise<void> {
  const task = await fetchB24Task(pool, taskId);
  if (!task) return;

  const dedupParsed: ParsedB24Webhook = {
    kind: "ONTASKADD",
    taskId,
    commentId: null,
    commentItemId: null,
    messageId: null,
    viaTaskChat: false,
  };
  const first = await tryClaimInboundDedup(pool, dedupParsed);
  if (!first) return;

  const existing = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
  if (existing.rows[0]) return;

  const coordId = await loadIntakeCoordinatorB24UserId(pool);
  if (coordId && task.responsibleId === coordId) {
    const result = await createAutoClaimFromB24Task(pool, taskId, task, { eligible: true, mode: "coordinator" });
    if (result?.outboxId) deliverSoon(pool, result.outboxId);
    if (result) {
      await onOrkB24ReviewResolved(pool, taskId);
      await writeOrkAudit(pool, {
        channel: "lk",
        action: "b24.claim_draft_created",
        target: String(taskId),
        details: { claim_id: result.claimId, via: "coordinator_responsible" },
      });
    }
    return;
  }

  const staff = task.responsibleId ? await isOrkStaffB24Responsible(pool, task.responsibleId) : null;
  const hasPret = titleHasPretensionMarker(task.title);
  const inStaff = Boolean(staff);

  if (!inStaff || !hasPret) {
    if (inStaff || hasPret) {
      await withTx(pool, async (db) => {
        await enqueueReview(
          db,
          {
            taskId,
            title: task.title,
            responsibleId: task.responsibleId,
            responsibleName: staff?.fullName ?? "",
          },
          reviewReason(inStaff, hasPret),
        );
      });
    }
    return;
  }

  const result = await createAutoClaimFromB24Task(pool, taskId, task, { eligible: true, mode: "staff", staff: staff! });
  if (result?.outboxId) deliverSoon(pool, result.outboxId);
  if (result) {
    await onOrkB24ReviewResolved(pool, taskId);
    await writeOrkAudit(pool, {
      channel: "lk",
      action: "b24.claim_draft_created",
      target: String(taskId),
      details: { claim_id: result.claimId },
    });
  }
}

export type AutoClaimFromB24Result = { claimId: string; outboxId: number | null };

function trimDescription(description: string): { text: string; truncated: boolean } {
  const max = 20000;
  if (description.length <= max) return { text: description, truncated: false };
  return { text: description.slice(0, max), truncated: true };
}

export async function createAutoClaimFromB24Task(
  pool: Pool,
  taskId: number,
  task: FetchedB24Task,
  eligibility: Extract<B24AutoClaimEligibility, { eligible: true }>,
): Promise<AutoClaimFromB24Result | null> {
  const settings = await loadOrkSettings(pool);
  const testMode = settings.globalTestMode;
  const claimNo = String(taskId);
  const coordinatorMode = eligibility.mode === "coordinator";
  const staff = eligibility.mode === "staff" ? eligibility.staff : null;
  const desc = trimDescription(task.description ?? "");

  const result = await withTx(pool, async (db) => {
    const dup = await db.query(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    if (dup.rows[0]) return null;

    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (
         b24_task_id, claim_no, b24_url, appeal_created_at, client_name, fields, stage,
         test_mode, lk_source, current_agent_code, responsible_user_id, manager_name, manager_b24_id, b24_task_title
       ) VALUES (
         $1, $2, $3, COALESCE($4::timestamptz, NOW()), '', '{}'::jsonb, 'P1',
         $5, 'b24', 'coordinator', $6::uuid, $7, $8, $9
       )
       RETURNING id::text`,
      [
        taskId,
        claimNo,
        task.b24Url,
        task.createdAt,
        testMode,
        coordinatorMode ? null : staff!.userId,
        coordinatorMode ? "" : staff!.fullName,
        coordinatorMode ? null : task.responsibleId,
        task.title.slice(0, 500),
      ],
    );
    const claimId = ins.rows[0]!.id;
    if (task.attachments?.length) {
      await insertB24ClaimAttachments(db, claimId, "b24_task", task.attachments);
    }
  const createdByPayload = task.createdById
      ? { b24_id: task.createdById, name: task.createdByName || "" }
      : null;
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'b24_task_added', $2, 'Битрикс24', $3::jsonb)`,
      [
        claimId,
        `Задача Б24 №${taskId}: ${task.title.slice(0, 200)}`,
        JSON.stringify({
          b24_task_id: taskId,
          title: task.title,
          description: desc.text.slice(0, 500),
          created_by: createdByPayload,
        }),
      ],
    );
    const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId("b24-task", taskId, "created"), "claim.created", {
      event: "claim.created",
      claim_b24_task_id: taskId,
      claim_no: claimNo,
      claim_id: claimId,
      lk_url: claimLkUrl(claimId),
      test_mode: testMode,
      source: "b24",
      created_at: toMskIso(new Date()),
      title: task.title,
      description: desc.text,
      description_truncated: desc.truncated,
      created_by: createdByPayload,
      crm: task.crm ?? null,
      attachments: task.attachments ?? [],
      intake,
    });
    return { claimId, outboxId };
  });

  return result;
}

async function enqueueCommentReadFailure(
  pool: Pool,
  taskId: number,
  reason: string,
): Promise<void> {
  const task = await fetchB24Task(pool, taskId);
  const staff = task?.responsibleId ? await isOrkStaffB24Responsible(pool, task.responsibleId) : null;
  await withTx(pool, async (db) => {
    await enqueueReview(
      db,
      {
        taskId,
        title: task?.title ?? `Задача Б24 №${taskId}`,
        responsibleId: task?.responsibleId ?? null,
        responsibleName: staff?.fullName ?? "",
      },
      reason.slice(0, 200),
    );
  });
}

export async function processB24CommentAdded(pool: Pool, parsed: ParsedB24Webhook): Promise<void> {
  const taskId = parsed.taskId;
  const commentId = parsed.commentId!;
  const claim = await pool.query<{ id: string; claim_no: string; test_mode: boolean }>(
    `SELECT id::text, claim_no, test_mode FROM ork_claims WHERE b24_task_id = $1`,
    [taskId],
  );
  const row = claim.rows[0];
  if (!row) return;

  await backfillTaskAttachmentsIfNeeded(pool, row.id, taskId);
  const { comment, failureCode } = await fetchB24TaskComment(
    pool,
    {
      taskId,
      commentId,
      commentItemId: parsed.commentItemId,
      messageId: parsed.messageId,
      viaTaskChat: parsed.viaTaskChat,
    },
    row.id,
  );
  if (!comment) {
    const code = failureCode ?? "comment_read_failed";
    await enqueueCommentReadFailure(pool, taskId, `b24_comment_read_failed:${code}`);
    return;
  }
  if (comment.isSystem) return;
  if (comment.authorB24Id && (await isOrkAgentB24User(pool, comment.authorB24Id))) return;

  const dedup = await tryClaimInboundDedup(pool, parsed);
  if (!dedup) return;

  const attachmentCount = comment.attachments.length;
  const unresolvedCount = comment.unresolvedAttachmentCount;
  if (unresolvedCount > 0) {
    await writeOrkAudit(pool, {
      channel: "lk",
      action: "b24.events.attachment_unresolved",
      target: String(taskId),
      details: {
        code: comment.unresolvedAttachmentCode ?? "unknown",
        count: unresolvedCount,
        via_task_chat: parsed.viaTaskChat,
      },
    });
  }

  const attachmentNote = attachmentCount
    ? ` (вложений: ${attachmentCount})`
    : unresolvedCount > 0
      ? ` (вложений: ${unresolvedCount} (не удалось прочитать))`
      : "";
  const textLimit = attachmentNote ? 300 : 400;
  const timeline = `${comment.authorName || "Б24"}: ${comment.text.slice(0, textLimit)}${attachmentNote}`;
  const attachmentFileIds = comment.attachments.map((a) => a.file_id);

  const source = parsed.viaTaskChat ? "b24_task_chat" : "b24_comment";
  const outboxId = await withTx(pool, async (db) => {
    if (comment.attachments.length) {
      await insertB24ClaimAttachments(db, row.id, source, comment.attachments);
    }
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'b24_comment', $2, $3, $4::jsonb)`,
      [
        row.id,
        timeline,
        comment.authorName || "Битрикс24",
        JSON.stringify({
          source: parsed.viaTaskChat ? "b24_task_chat" : "b24_comment",
          comment_id: commentId,
          message_id: parsed.messageId,
          attachment_count: attachmentCount,
          attachment_file_ids: attachmentFileIds,
          unresolved_attachment_count: unresolvedCount,
          author_b24_id: comment.authorB24Id,
        }),
      ],
    );
    return enqueueAgentEvent(db, buildDeliveryId("b24-comment", commentId), "claim.b24_comment", {
      event: "claim.b24_comment",
      claim_b24_task_id: taskId,
      claim_no: row.claim_no,
      test_mode: row.test_mode,
      comment_id: commentId,
      author: { b24_user_id: comment.authorB24Id, name: comment.authorName },
      text: comment.text,
      created_at: comment.createdAt ? toMskIso(new Date(comment.createdAt)) : toMskIso(new Date()),
      attachments: comment.attachments,
    });
  });

  deliverSoon(pool, outboxId);
}

export async function processB24Inbound(pool: Pool, parsed: ParsedB24Webhook): Promise<void> {
  if (parsed.kind === "ONTASKADD") {
    await processB24TaskAdded(pool, parsed.taskId);
    return;
  }
  await processB24CommentAdded(pool, parsed);
}