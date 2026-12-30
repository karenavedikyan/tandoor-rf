import type { Pool, PoolClient } from "pg";
import { mapBitrixTaskStatus } from "../../bitrix24/normalize-task";
import type { ClaimB24CommentAttachment } from "../agent-event-types";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "../agent-webhook";
import { insertB24ClaimAttachments } from "../claim-attachments";
import { toMskIso } from "../format";
import { withTx } from "../service";
import { writeOrkAudit } from "../audit";
import { isOrkAgentB24User } from "../agents-b24-catalog";
import { fetchB24TaskComment } from "./comments";
import { notifyB24ReadFailure } from "./b24-read";
import type { ParsedB24Webhook } from "./parse";
import { tryClaimInboundDedup } from "./inbound-dedup";
import { taskRecord } from "./task-fetch";
import { fetchB24TaskAttachments } from "./task-attachments";
import { orkB24Call } from "./b24-read";
import { enqueueB24CommentAttachmentRetry } from "./attachment-retry";

type Db = Pool | PoolClient;

const B24_STATUS_COMPLETED = 5;

export type KnownSubtaskContext = {
  subtaskId: string;
  subtaskB24TaskId: number;
  title: string;
  assigneeLabel: string;
  attachmentIds: string[];
  syncedB24FileIds: string[];
  lastB24Status: number | null;
  completedAt: Date | null;
  claimId: string;
  claimB24TaskId: number;
  claimNo: string;
  testMode: boolean;
  archivedAt: Date | null;
  deletedAt: Date | null;
};

function readField(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (key in record) return record[key];
    const lower = key.toLowerCase();
    if (lower in record) return record[lower];
    const upper = key.toUpperCase();
    if (upper in record) return record[upper];
  }
  return undefined;
}

function parseB24StatusNumeric(record: Record<string, unknown>): number | null {
  const raw =
    readField(record, ["REAL_STATUS", "realStatus"]) ?? readField(record, ["STATUS", "status"]);
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function parseSyncedFileIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    const s = String(item).trim();
    if (s) out.push(s);
  }
  return out;
}

export async function loadKnownSubtaskContext(db: Db, b24TaskId: number): Promise<KnownSubtaskContext | null> {
  const r = await db.query<{
    subtask_id: string;
    title: string;
    assignee_label: string;
    attachment_ids: unknown;
    synced_b24_file_ids: unknown;
    last_b24_status: number | null;
    completed_at: Date | null;
    claim_id: string;
    claim_b24_task_id: string;
    claim_no: string;
    test_mode: boolean;
    archived_at: Date | null;
    deleted_at: Date | null;
  }>(
    `SELECT s.id::text AS subtask_id, s.title, s.assignee_label, s.attachment_ids, s.synced_b24_file_ids,
            s.last_b24_status, s.completed_at,
            c.id::text AS claim_id, c.b24_task_id::text AS claim_b24_task_id, c.claim_no, c.test_mode,
            c.archived_at, c.deleted_at
       FROM ork_claim_subtasks s
       JOIN ork_claims c ON c.id = s.claim_id
      WHERE s.b24_task_id = $1
      LIMIT 1`,
    [b24TaskId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const claimB24 = Number(row.claim_b24_task_id);
  if (!Number.isSafeInteger(claimB24) || claimB24 <= 0) return null;
  const attachmentIds = Array.isArray(row.attachment_ids) ? (row.attachment_ids as string[]) : [];
  return {
    subtaskId: row.subtask_id,
    subtaskB24TaskId: b24TaskId,
    title: row.title,
    assigneeLabel: row.assignee_label,
    attachmentIds,
    syncedB24FileIds: parseSyncedFileIds(row.synced_b24_file_ids),
    lastB24Status: row.last_b24_status,
    completedAt: row.completed_at,
    claimId: row.claim_id,
    claimB24TaskId: claimB24,
    claimNo: row.claim_no,
    testMode: row.test_mode,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
  };
}

function claimLifecycleBlocks(ctx: KnownSubtaskContext): boolean {
  return ctx.deletedAt != null || ctx.archivedAt != null;
}

async function resolveInitialB24FileIds(db: Db, claimId: string, attachmentIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!attachmentIds.length) return out;
  const r = await db.query<{ b24_file_id: string | null }>(
    `SELECT b24_file_id::text FROM ork_claim_attachments
      WHERE claim_id = $1::uuid AND id = ANY($2::uuid[]) AND b24_file_id IS NOT NULL`,
    [claimId, attachmentIds],
  );
  for (const row of r.rows) {
    if (row.b24_file_id) out.add(row.b24_file_id);
  }
  return out;
}

async function fetchSubtaskTaskRecord(
  pool: Pool,
  taskId: number,
  claimId: string,
): Promise<Record<string, unknown> | null> {
  const res = await orkB24Call(
    "tasks.task.get",
    {
      taskId,
      select: ["ID", "TITLE", "REAL_STATUS", "STATUS", "UF_TASK_WEBDAV_FILES", "CHANGED_DATE"],
    },
    { maxAttempts: 1 },
  );
  if (!res.ok) {
    await notifyB24ReadFailure(
      pool,
      { action: "tasks.task.get", taskId, claimId, testMode: false },
      res.code,
    );
    return null;
  }
  return taskRecord(res.result);
}

export async function processKnownSubtaskCommentAdded(pool: Pool, parsed: ParsedB24Webhook): Promise<boolean> {
  const ctx = await loadKnownSubtaskContext(pool, parsed.taskId);
  if (!ctx) return false;
  if (claimLifecycleBlocks(ctx)) return true;

  const commentId = parsed.commentId!;
  const { comment, failureCode } = await fetchB24TaskComment(
    pool,
    {
      taskId: parsed.taskId,
      commentId,
      commentItemId: parsed.commentItemId,
      messageId: parsed.messageId,
      viaTaskChat: parsed.viaTaskChat,
    },
    ctx.claimId,
  );
  if (!comment) {
    const code = failureCode ?? "comment_read_failed";
    const alreadyNotified =
      code === "chat_id_missing" || code === "chat_message_missing" || code === "comment_item_missing";
    if (!alreadyNotified) {
      await notifyB24ReadFailure(
        pool,
        { action: "b24_comment", taskId: parsed.taskId, claimId: ctx.claimId, testMode: ctx.testMode },
        code,
      );
    }
    return true;
  }
  if (comment.isSystem) return true;
  if (comment.authorB24Id && (await isOrkAgentB24User(pool, comment.authorB24Id))) return true;

  const dedup = await tryClaimInboundDedup(pool, parsed);
  if (!dedup) return true;

  const attachmentCount = comment.attachments.length;
  const unresolvedCount = comment.unresolvedAttachmentCount;
  if (unresolvedCount > 0) {
    await writeOrkAudit(pool, {
      channel: "lk",
      action: "b24.events.attachment_unresolved",
      target: String(parsed.taskId),
      details: {
        code: comment.unresolvedAttachmentCode ?? "unknown",
        count: unresolvedCount,
        via_task_chat: parsed.viaTaskChat,
        subtask: true,
      },
    });
  }

  const author = comment.authorName || "Б24";
  const attachmentNote = attachmentCount
    ? ` (вложений: ${attachmentCount})`
    : unresolvedCount > 0
      ? ` (вложений: ${unresolvedCount} (не удалось прочитать))`
      : "";
  const textLimit = attachmentNote ? 300 : 400;
  const bodyText = comment.text.slice(0, textLimit);
  const timeline = `Подзадача «${ctx.title.slice(0, 120)}»: ${author}: ${bodyText}${attachmentNote}`;
  const attachmentFileIds = comment.attachments.map((a) => a.file_id);
  const source = parsed.viaTaskChat ? "b24_task_chat" : "b24_comment";

  const outboxId = await withTx(pool, async (db) => {
    if (comment.attachments.length) {
      await insertB24ClaimAttachments(db, ctx.claimId, source, comment.attachments);
    }
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'b24_comment', $2, $3, $4::jsonb)`,
      [
        ctx.claimId,
        timeline,
        author || "Битрикс24",
        JSON.stringify({
          source: parsed.viaTaskChat ? "b24_task_chat" : "b24_comment",
          comment_id: commentId,
          message_id: parsed.messageId,
          subtask_b24_task_id: ctx.subtaskB24TaskId,
          attachment_count: attachmentCount,
          attachment_file_ids: attachmentFileIds,
          unresolved_attachment_count: unresolvedCount,
          author_b24_id: comment.authorB24Id,
        }),
      ],
    );
    return enqueueAgentEvent(db, buildDeliveryId("b24-comment", commentId), "claim.b24_comment", {
      event: "claim.b24_comment",
      claim_b24_task_id: ctx.claimB24TaskId,
      claim_no: ctx.claimNo,
      test_mode: ctx.testMode,
      comment_id: commentId,
      author: { b24_user_id: comment.authorB24Id, name: comment.authorName },
      text: comment.text,
      created_at: comment.createdAt ? toMskIso(new Date(comment.createdAt)) : toMskIso(new Date()),
      attachments: comment.attachments,
      subtask: {
        b24_task_id: ctx.subtaskB24TaskId,
        title: ctx.title,
        assignee_label: ctx.assigneeLabel,
      },
    });
  });

  deliverSoon(pool, outboxId);

  if (unresolvedCount > 0) {
    await enqueueB24CommentAttachmentRetry(pool, {
      claimId: ctx.claimId,
      b24TaskId: parsed.taskId,
      commentId,
      commentItemId: parsed.commentItemId,
      messageId: parsed.messageId,
      viaTaskChat: parsed.viaTaskChat,
      subtaskB24TaskId: ctx.subtaskB24TaskId,
      subtaskTitle: ctx.title,
    });
  }
  return true;
}

function pickNewSubtaskFiles(
  attachments: ClaimB24CommentAttachment[],
  initialIds: Set<string>,
  syncedIds: Set<string>,
): ClaimB24CommentAttachment[] {
  const out: ClaimB24CommentAttachment[] = [];
  for (const a of attachments) {
    const id = String(a.file_id).trim();
    if (!id) continue;
    if (initialIds.has(id)) continue;
    if (syncedIds.has(id)) continue;
    out.push(a);
  }
  return out;
}

export async function processKnownSubtaskTaskUpdated(pool: Pool, taskId: number): Promise<boolean> {
  const ctx = await loadKnownSubtaskContext(pool, taskId);
  if (!ctx) return false;
  if (claimLifecycleBlocks(ctx)) return true;

  const record = await fetchSubtaskTaskRecord(pool, taskId, ctx.claimId);
  if (!record) return true;

  const statusNum = parseB24StatusNumeric(record);
  const statusLabel = statusNum === null ? "unknown" : mapBitrixTaskStatus(statusNum);
  const attachments = await fetchB24TaskAttachments(pool, record);
  const initialB24Ids = await resolveInitialB24FileIds(pool, ctx.claimId, ctx.attachmentIds);
  const syncedSet = new Set(ctx.syncedB24FileIds);

  const deliveryIds: number[] = [];

  await withTx(pool, async (db) => {
    const locked = await db.query<{
      last_b24_status: number | null;
      synced_b24_file_ids: unknown;
    }>(
      `SELECT last_b24_status, synced_b24_file_ids FROM ork_claim_subtasks WHERE id = $1::uuid FOR UPDATE`,
      [ctx.subtaskId],
    );
    const live = locked.rows[0];
    if (!live) return;

    const liveSynced = new Set([...syncedSet, ...parseSyncedFileIds(live.synced_b24_file_ids)]);
    const liveNewFiles = pickNewSubtaskFiles(attachments, initialB24Ids, liveSynced);

    const prevStatus = live.last_b24_status;
    const wasCompleted = prevStatus === B24_STATUS_COMPLETED;
    const isCompleted = statusNum === B24_STATUS_COMPLETED;
    const becameCompleted = isCompleted && !wasCompleted;
    const reopened = !isCompleted && wasCompleted;

    if (becameCompleted) {
      const completedAt = new Date();
      await db.query(
        `UPDATE ork_claim_subtasks
            SET completed_at = $2, last_b24_status = $3, updated_at = NOW()
          WHERE id = $1::uuid`,
        [ctx.subtaskId, completedAt, B24_STATUS_COMPLETED],
      );
      const timeline = `Подзадача «${ctx.title.slice(0, 160)}» завершена в Битрикс24.`;
      await db.query(
        `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
         VALUES ($1::uuid, 'b24_subtask_completed', $2, 'Битрикс24', $3::jsonb)`,
        [
          ctx.claimId,
          timeline,
          JSON.stringify({
            subtask_b24_task_id: ctx.subtaskB24TaskId,
            title: ctx.title,
            assignee_label: ctx.assigneeLabel,
            b24_status: statusNum,
            b24_status_label: statusLabel,
          }),
        ],
      );
      const outId = await enqueueAgentEvent(
        db,
        buildDeliveryId("b24-subtask-complete", ctx.subtaskB24TaskId, completedAt.toISOString()),
        "claim.b24_subtask_completed",
        {
          event: "claim.b24_subtask_completed",
          claim_b24_task_id: ctx.claimB24TaskId,
          claim_no: ctx.claimNo,
          test_mode: ctx.testMode,
          completed_at: toMskIso(completedAt),
          subtask: {
            b24_task_id: ctx.subtaskB24TaskId,
            title: ctx.title,
            assignee_label: ctx.assigneeLabel,
          },
        },
      );
      if (outId) deliveryIds.push(outId);
    } else if (reopened) {
      await db.query(
        `UPDATE ork_claim_subtasks
            SET completed_at = NULL, last_b24_status = $2, updated_at = NOW()
          WHERE id = $1::uuid`,
        [ctx.subtaskId, statusNum],
      );
    } else if (statusNum !== null && statusNum !== prevStatus) {
      await db.query(
        `UPDATE ork_claim_subtasks SET last_b24_status = $2, updated_at = NOW() WHERE id = $1::uuid`,
        [ctx.subtaskId, statusNum],
      );
    }

    if (liveNewFiles.length) {
      await insertB24ClaimAttachments(db, ctx.claimId, "b24_task", liveNewFiles);
      const names = liveNewFiles.map((f) => f.name).slice(0, 5).join(", ");
      const extra = liveNewFiles.length > 5 ? ` и ещё ${liveNewFiles.length - 5}` : "";
      const timeline = `Подзадача «${ctx.title.slice(0, 100)}»: добавлены файлы: ${names}${extra}.`;
      const mergedSynced = [...liveSynced, ...liveNewFiles.map((f) => String(f.file_id))];
      await db.query(
        `UPDATE ork_claim_subtasks SET synced_b24_file_ids = $2::jsonb, updated_at = NOW() WHERE id = $1::uuid`,
        [ctx.subtaskId, JSON.stringify([...mergedSynced])],
      );
      await db.query(
        `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
         VALUES ($1::uuid, 'b24_subtask_files', $2, 'Битрикс24', $3::jsonb)`,
        [
          ctx.claimId,
          timeline.slice(0, 4000),
          JSON.stringify({
            subtask_b24_task_id: ctx.subtaskB24TaskId,
            file_ids: liveNewFiles.map((f) => f.file_id),
            file_count: liveNewFiles.length,
          }),
        ],
      );
    }
  });

  for (const id of deliveryIds) deliverSoon(pool, id);

  return true;
}