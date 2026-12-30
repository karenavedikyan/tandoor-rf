import type { Pool } from "pg";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "../agent-webhook";
import { claimLkUrl, loadOrkSettings, withTx } from "../service";
import { toMskIso } from "../format";
import { writeOrkAudit } from "../audit";
import type { ParsedB24Webhook } from "./parse";
import { tryClaimInboundDedup } from "./inbound-dedup";
import { fetchB24Task, isCoordinatorInTask } from "./task-fetch";
import { fetchB24TaskComment } from "./comments";
import type { FetchedB24Task } from "./task-fetch";
import { loadIntakeCoordinatorB24UserId, isOrkAgentB24User } from "../agents-b24-catalog";
import { computeClaimIntake } from "../claim-intake";
import { loadClaimIntakeSource } from "../claim-intake-load";
import { insertB24ClaimAttachments, backfillTaskAttachmentsIfNeeded } from "../claim-attachments";
import { notifyB24ReadFailure } from "./b24-read";
import { isClaimB24SubtaskIntakeBlocked } from "./claim-subtask-intake";
import { processKnownSubtaskCommentAdded, processKnownSubtaskTaskUpdated } from "./claim-subtask-sync";
import { enqueueB24CommentAttachmentRetry } from "./attachment-retry";

export { tryClaimInboundDedup } from "./inbound-dedup";

/** Claims the owner deleted for good on 24.12.2026: never create them again from Bitrix events. */
const PURGED_B24_TASK_IDS: ReadonlySet<number> = new Set([
  1057481, 1057967, 1057975, 1058015, 1058027, 1058029, 1058047, 1058053, 1058095, 1058097, 1058105, 1058107,
  1058109, 1058111, 1058157, 1058187, 1058191, 1058243, 1058259, 1058291, 1058305, 1058385, 1058571, 1058999,
  1059001,
]);

async function claimExistsForB24Task(pool: Pool, taskId: number): Promise<boolean> {
  const existing = await pool.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1 LIMIT 1`, [taskId]);
  return (existing.rowCount ?? 0) > 0;
}

async function tryCreateCoordinatorClaim(
  pool: Pool,
  taskId: number,
  task: FetchedB24Task,
  via: "coordinator_in_task",
): Promise<AutoClaimFromB24Result | null> {
  const result = await createAutoClaimFromB24Task(pool, taskId, task);
  if (result?.outboxId) deliverSoon(pool, result.outboxId);
  if (result) {
    await writeOrkAudit(pool, {
      channel: "lk",
      action: "b24.claim_draft_created",
      target: String(taskId),
      details: { claim_id: result.claimId, via },
    });
  }
  return result;
}

export async function processB24TaskAdded(pool: Pool, taskId: number): Promise<void> {
  if (PURGED_B24_TASK_IDS.has(taskId)) return;
  if (await claimExistsForB24Task(pool, taskId)) return;

  const coordId = await loadIntakeCoordinatorB24UserId(pool);
  if (!coordId) return;

  const task = await fetchB24Task(pool, taskId, null, { intakeCoordinatorId: coordId });
  if (!task) return;

  if (!isCoordinatorInTask(task, coordId)) return;

  if (
    await isClaimB24SubtaskIntakeBlocked(pool, taskId, task.parentId, {
      failureMode: "audit_only",
      singleAttempt: true,
      transportMaxAttempts: 1,
    })
  ) {
    return;
  }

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

  if (await claimExistsForB24Task(pool, taskId)) return;

  await tryCreateCoordinatorClaim(pool, taskId, task, "coordinator_in_task");
}

export async function processB24TaskUpdated(pool: Pool, taskId: number): Promise<void> {
  if (PURGED_B24_TASK_IDS.has(taskId)) return;
  if (await claimExistsForB24Task(pool, taskId)) return;
  if (await processKnownSubtaskTaskUpdated(pool, taskId)) return;

  const coordId = await loadIntakeCoordinatorB24UserId(pool);
  if (!coordId) return;

  const task = await fetchB24Task(pool, taskId, null, {
    failureMode: "audit_only",
    singleAttempt: true,
    transportMaxAttempts: 1,
    intakeCoordinatorId: coordId,
  });
  if (!task) return;

  if (!isCoordinatorInTask(task, coordId)) return;

  if (
    await isClaimB24SubtaskIntakeBlocked(pool, taskId, task.parentId, {
      failureMode: "audit_only",
      singleAttempt: true,
      transportMaxAttempts: 1,
    })
  ) {
    return;
  }

  if (await claimExistsForB24Task(pool, taskId)) return;

  await tryCreateCoordinatorClaim(pool, taskId, task, "coordinator_in_task");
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
): Promise<AutoClaimFromB24Result | null> {
  const settings = await loadOrkSettings(pool);
  const testMode = settings.globalTestMode;
  const claimNo = String(taskId);
  const desc = trimDescription(task.description ?? "");

  const result = await withTx(pool, async (db) => {
    await db.query(`SELECT pg_advisory_xact_lock($1::bigint)`, [taskId]);

    const ins = await db.query<{ id: string }>(
        `INSERT INTO ork_claims (
           b24_task_id, claim_no, b24_url, appeal_created_at, client_name, fields, stage,
           test_mode, lk_source, current_agent_code, responsible_user_id, manager_name, manager_b24_id, b24_task_title
         ) VALUES (
           $1, $2, $3, COALESCE($4::timestamptz, NOW()), '', '{}'::jsonb, 'P1',
           $5, 'b24', 'coordinator', NULL, '', NULL, $6
         )
         ON CONFLICT (b24_task_id) DO NOTHING
         RETURNING id::text`,
        [taskId, claimNo, task.b24Url, task.createdAt, testMode, task.title.slice(0, 500)],
      );
      const claimId = ins.rows[0]?.id;
      if (!claimId) return null;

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

export async function processB24CommentAdded(pool: Pool, parsed: ParsedB24Webhook): Promise<void> {
  const taskId = parsed.taskId;
  const commentId = parsed.commentId!;
  const claim = await pool.query<{ id: string; claim_no: string; test_mode: boolean }>(
    `SELECT id::text, claim_no, test_mode FROM ork_claims WHERE b24_task_id = $1`,
    [taskId],
  );
  const row = claim.rows[0];
  if (!row) {
    if (await processKnownSubtaskCommentAdded(pool, parsed)) return;
    return;
  }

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
    const alreadyNotified =
      code === "chat_id_missing" || code === "chat_message_missing" || code === "comment_item_missing";
    if (!alreadyNotified) {
      await notifyB24ReadFailure(
        pool,
        { action: "b24_comment", taskId, claimId: row.id, testMode: row.test_mode },
        code,
      );
    }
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

  if (unresolvedCount > 0) {
    await enqueueB24CommentAttachmentRetry(pool, {
      claimId: row.id,
      b24TaskId: taskId,
      commentId,
      commentItemId: parsed.commentItemId,
      messageId: parsed.messageId,
      viaTaskChat: parsed.viaTaskChat,
    });
  }
}

export async function processB24Inbound(pool: Pool, parsed: ParsedB24Webhook): Promise<void> {
  if (parsed.kind === "ONTASKADD") {
    await processB24TaskAdded(pool, parsed.taskId);
    return;
  }
  if (parsed.kind === "ONTASKUPDATE") {
    await processB24TaskUpdated(pool, parsed.taskId);
    return;
  }
  await processB24CommentAdded(pool, parsed);
}