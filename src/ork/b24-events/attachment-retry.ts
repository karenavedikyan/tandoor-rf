import type { Pool, PoolClient } from "pg";
import type { ClaimB24CommentAttachment } from "../agent-event-types";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "../agent-webhook";
import { insertB24ClaimAttachments } from "../claim-attachments";
import { writeOrkAudit } from "../audit";
import { withTx } from "../service";
import { fetchB24TaskComment } from "./comments";
import { b24CommentAttachmentRetryTableExists } from "./attachment-retry-schema";

type Db = Pool | PoolClient;

/** Повторное чтение вложений Б24 в ЛК отключено (в тестах: ORK_B24_ATTACHMENT_RETRY_ENABLED=1). */
export function isB24CommentAttachmentRetryEnabled(): boolean {
  return process.env.ORK_B24_ATTACHMENT_RETRY_ENABLED === "1";
}

/** Minutes after a failed retry before the next attempt (five retries). */
export const B24_ATTACHMENT_RETRY_MINUTES = [1, 5, 15, 60, 360] as const;

export type B24CommentAttachmentRetryEnqueue = {
  claimId: string;
  b24TaskId: number;
  commentId: number;
  commentItemId: number | null;
  messageId: number | null;
  viaTaskChat: boolean;
  subtaskB24TaskId?: number | null;
  subtaskTitle?: string | null;
};

export async function enqueueB24CommentAttachmentRetry(
  db: Db,
  input: B24CommentAttachmentRetryEnqueue,
): Promise<void> {
  if (!isB24CommentAttachmentRetryEnabled()) return;
  if (!(await b24CommentAttachmentRetryTableExists(db))) return;

  await db.query(
    `INSERT INTO ork_b24_comment_attachment_retry (
       claim_id, b24_task_id, comment_id, comment_item_id, message_id, via_task_chat,
       subtask_b24_task_id, subtask_title, status, next_attempt_at
     ) VALUES (
       $1::uuid, $2, $3, $4, $5, $6, $7, $8, 'pending', NOW() + INTERVAL '1 minute'
     )
     ON CONFLICT (b24_task_id, comment_id) DO UPDATE SET
       status = CASE
         WHEN ork_b24_comment_attachment_retry.status IN ('completed', 'cancelled') THEN ork_b24_comment_attachment_retry.status
         ELSE 'pending'
       END,
       next_attempt_at = CASE
         WHEN ork_b24_comment_attachment_retry.status IN ('completed', 'cancelled') THEN ork_b24_comment_attachment_retry.next_attempt_at
         ELSE LEAST(ork_b24_comment_attachment_retry.next_attempt_at, NOW())
       END,
       subtask_title = CASE
         WHEN EXCLUDED.subtask_title <> '' THEN EXCLUDED.subtask_title
         ELSE ork_b24_comment_attachment_retry.subtask_title
       END,
       updated_at = NOW()
     WHERE ork_b24_comment_attachment_retry.status NOT IN ('completed', 'cancelled')`,
    [
      input.claimId,
      input.b24TaskId,
      input.commentId,
      input.commentItemId,
      input.messageId,
      input.viaTaskChat,
      input.subtaskB24TaskId ?? null,
      (input.subtaskTitle ?? "").slice(0, 500),
    ],
  );
}

type RetryRow = {
  id: number;
  claim_id: string;
  b24_task_id: number;
  comment_id: number;
  comment_item_id: number | null;
  message_id: number | null;
  via_task_chat: boolean;
  subtask_b24_task_id: number | null;
  subtask_title: string;
  attempts: number;
};

async function loadSubtaskAgentMeta(
  db: Db,
  subtaskB24TaskId: number | null,
): Promise<{ title: string; assignee_label: string } | null> {
  if (!subtaskB24TaskId || !Number.isSafeInteger(subtaskB24TaskId) || subtaskB24TaskId <= 0) return null;
  const r = await db.query<{ title: string; assignee_label: string }>(
    `SELECT title, assignee_label FROM ork_claim_subtasks WHERE b24_task_id = $1 LIMIT 1`,
    [subtaskB24TaskId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return { title: row.title ?? "", assignee_label: row.assignee_label ?? "" };
}

async function loadClaimRetryContext(
  db: Db,
  claimId: string,
): Promise<{ claimNo: string; testMode: boolean; claimB24TaskId: number; blocked: boolean } | null> {
  const r = await db.query<{
    claim_no: string;
    test_mode: boolean;
    b24_task_id: string;
    archived_at: Date | null;
    deleted_at: Date | null;
  }>(
    `SELECT claim_no, test_mode, b24_task_id::text, archived_at, deleted_at FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const claimB24TaskId = Number(row.b24_task_id);
  if (!Number.isSafeInteger(claimB24TaskId) || claimB24TaskId <= 0) return null;
  return {
    claimNo: row.claim_no,
    testMode: row.test_mode,
    claimB24TaskId,
    blocked: row.deleted_at != null || row.archived_at != null,
  };
}

async function listExistingB24FileIds(db: Db, claimId: string): Promise<Set<string>> {
  const r = await db.query<{ b24_file_id: string }>(
    `SELECT b24_file_id::text FROM ork_claim_attachments
      WHERE claim_id = $1::uuid AND b24_file_id IS NOT NULL`,
    [claimId],
  );
  return new Set(r.rows.map((row) => row.b24_file_id));
}

function pickNewAttachments(
  attachments: ClaimB24CommentAttachment[],
  existing: Set<string>,
): ClaimB24CommentAttachment[] {
  const out: ClaimB24CommentAttachment[] = [];
  for (const a of attachments) {
    const id = String(a.file_id).trim();
    if (!id || existing.has(id)) continue;
    out.push(a);
    existing.add(id);
  }
  return out;
}

function timelineLoadedText(subtaskTitle: string, count: number): string {
  const base = `Догружены файлы из Битрикс24: ${count}`;
  const title = subtaskTitle.trim();
  if (!title) return base;
  return `Подзадача «${title.slice(0, 120)}»: ${base}`;
}

function timelineFailedText(subtaskTitle: string): string {
  const base = "Не удалось прочитать вложения из Битрикс24; файлы остаются в задаче Битрикс24.";
  const title = subtaskTitle.trim();
  if (!title) return base;
  return `Подзадача «${title.slice(0, 120)}»: ${base}`;
}

function retryDelayMinutes(attemptsAfterFailure: number): number | undefined {
  return B24_ATTACHMENT_RETRY_MINUTES[attemptsAfterFailure - 1];
}

async function cancelRetryRow(db: Db, id: number): Promise<void> {
  await db.query(
    `UPDATE ork_b24_comment_attachment_retry
        SET status = 'cancelled', locked_until = NULL, updated_at = NOW()
      WHERE id = $1`,
    [id],
  );
}

async function completeRetryRow(db: Db, id: number): Promise<void> {
  await db.query(
    `UPDATE ork_b24_comment_attachment_retry
        SET status = 'completed', locked_until = NULL, updated_at = NOW()
      WHERE id = $1`,
    [id],
  );
}

async function scheduleRetryRow(db: Db, id: number, attempts: number): Promise<"pending" | "failed"> {
  const delay = retryDelayMinutes(attempts);
  if (delay === undefined) {
    await db.query(
      `UPDATE ork_b24_comment_attachment_retry
          SET status = 'failed', attempts = $2, locked_until = NULL, updated_at = NOW()
        WHERE id = $1`,
      [id, attempts],
    );
    return "failed";
  }
  await db.query(
    `UPDATE ork_b24_comment_attachment_retry
        SET status = 'pending', attempts = $2,
            next_attempt_at = NOW() + make_interval(mins => $3::int),
            locked_until = NULL, updated_at = NOW()
      WHERE id = $1`,
    [id, attempts, delay],
  );
  return "pending";
}

export async function processB24CommentAttachmentRetry(pool: Pool, row: RetryRow): Promise<void> {
  const ctx = await loadClaimRetryContext(pool, row.claim_id);
  if (!ctx) {
    await cancelRetryRow(pool, row.id);
    return;
  }
  if (ctx.blocked) {
    await cancelRetryRow(pool, row.id);
    return;
  }

  const b24TaskId = Number(row.b24_task_id);
  const commentId = Number(row.comment_id);
  const commentItemId = row.comment_item_id != null ? Number(row.comment_item_id) : null;
  const messageId = row.message_id != null ? Number(row.message_id) : null;
  const source = row.via_task_chat ? "b24_task_chat" : "b24_comment";
  const { comment, failureCode } = await fetchB24TaskComment(
    pool,
    {
      taskId: b24TaskId,
      commentId,
      commentItemId: Number.isSafeInteger(commentItemId) ? commentItemId : null,
      messageId: Number.isSafeInteger(messageId) ? messageId : null,
      viaTaskChat: row.via_task_chat,
    },
    row.claim_id,
  );

  if (!comment) {
    const nextAttempts = row.attempts + 1;
    const endState = await scheduleRetryRow(pool, row.id, nextAttempts);
    if (endState === "failed") {
      await recordAttachmentRetryExhausted(pool, row, nextAttempts);
    } else {
      await writeOrkAudit(pool, {
        channel: "lk",
        action: "b24.attachments_retry_deferred",
        target: String(row.b24_task_id),
        details: { comment_id: row.comment_id, code: failureCode ?? "comment_read_failed", attempt: nextAttempts },
      });
    }
    return;
  }

  const existing = await listExistingB24FileIds(pool, row.claim_id);
  const newFiles = pickNewAttachments(comment.attachments, new Set(existing));
  const unresolved = comment.unresolvedAttachmentCount;

  let outboxId: number | null = null;
  if (newFiles.length) {
    outboxId = await withTx(pool, async (db) => {
      await insertB24ClaimAttachments(db, row.claim_id, source, newFiles);
      await db.query(
        `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
         VALUES ($1::uuid, 'b24_attachments_loaded', $2, 'Битрикс24', $3::jsonb)`,
        [
          row.claim_id,
          timelineLoadedText(row.subtask_title, newFiles.length).slice(0, 4000),
          JSON.stringify({
            comment_id: row.comment_id,
            file_count: newFiles.length,
            file_ids: newFiles.map((f) => f.file_id),
            subtask_b24_task_id: row.subtask_b24_task_id,
            source,
          }),
        ],
      );
      const subtaskMeta = row.subtask_b24_task_id
        ? await loadSubtaskAgentMeta(db, Number(row.subtask_b24_task_id))
        : null;
      const subtaskPayload = row.subtask_b24_task_id
        ? {
            b24_task_id: Number(row.subtask_b24_task_id),
            title: (row.subtask_title || subtaskMeta?.title || "").slice(0, 500),
            assignee_label: subtaskMeta?.assignee_label ?? "",
          }
        : undefined;
      return enqueueAgentEvent(
        db,
        buildDeliveryId("b24-att-loaded", row.comment_id, newFiles.length, row.attempts),
        "claim.b24_attachments_loaded",
        {
          event: "claim.b24_attachments_loaded",
          claim_b24_task_id: ctx.claimB24TaskId,
          claim_no: ctx.claimNo,
          test_mode: ctx.testMode,
          comment_id: row.comment_id,
          file_count: newFiles.length,
          file_ids: newFiles.map((f) => f.file_id),
          subtask: subtaskPayload,
        },
      );
    });
    deliverSoon(pool, outboxId);
  }

  if (unresolved > 0) {
    const nextAttempts = row.attempts + 1;
    const endState = await scheduleRetryRow(pool, row.id, nextAttempts);
    if (endState === "failed") {
      await recordAttachmentRetryExhausted(pool, row, nextAttempts);
    }
    return;
  }

  await completeRetryRow(pool, row.id);
}

async function recordAttachmentRetryExhausted(pool: Pool, row: RetryRow, attempts: number): Promise<void> {
  await withTx(pool, async (db) => {
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'b24_attachments_failed', $2, 'Битрикс24', $3::jsonb)`,
      [
        row.claim_id,
        timelineFailedText(row.subtask_title).slice(0, 4000),
        JSON.stringify({
          comment_id: row.comment_id,
          subtask_b24_task_id: row.subtask_b24_task_id,
          attempts,
        }),
      ],
    );
  });
  await writeOrkAudit(pool, {
    channel: "lk",
    action: "b24.attachments_retry_exhausted",
    target: String(row.b24_task_id),
    details: {
      comment_id: row.comment_id,
      claim_id: row.claim_id,
      subtask_b24_task_id: row.subtask_b24_task_id,
      attempts,
    },
  });
}

export async function deliverDueB24AttachmentRetries(pool: Pool, limit = 10): Promise<number> {
  if (!isB24CommentAttachmentRetryEnabled()) return 0;
  if (!(await b24CommentAttachmentRetryTableExists(pool))) return 0;

  const claimed = await pool.query<RetryRow>(
    `UPDATE ork_b24_comment_attachment_retry q
        SET locked_until = NOW() + INTERVAL '2 minutes', updated_at = NOW()
      WHERE q.id IN (
        SELECT id FROM ork_b24_comment_attachment_retry
         WHERE status = 'pending' AND next_attempt_at <= NOW()
           AND (locked_until IS NULL OR locked_until < NOW())
         ORDER BY next_attempt_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
      )
      RETURNING q.id, q.claim_id::text AS claim_id, q.b24_task_id, q.comment_id, q.comment_item_id, q.message_id,
                q.via_task_chat, q.subtask_b24_task_id, COALESCE(q.subtask_title, '') AS subtask_title, q.attempts`,
    [limit],
  );

  for (const row of claimed.rows) {
    try {
      await processB24CommentAttachmentRetry(pool, row);
    } catch {
      const nextAttempts = row.attempts + 1;
      await scheduleRetryRow(pool, row.id, nextAttempts).catch(() => undefined);
    }
  }
  return claimed.rows.length;
}

export function startB24AttachmentRetryWorker(pool: Pool, intervalMs = 30_000): { stop: () => void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void deliverDueB24AttachmentRetries(pool)
      .catch(() => console.error("ORK B24 attachment retry worker: tick failed"))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

/** Test hook: run one queued row by primary key when it is due. */
export async function runB24AttachmentRetryByIdForTests(pool: Pool, id: number): Promise<void> {
  if (!(await b24CommentAttachmentRetryTableExists(pool))) return;
  await pool.query(
    `UPDATE ork_b24_comment_attachment_retry SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE id = $1`,
    [id],
  );
  await deliverDueB24AttachmentRetries(pool, 50);
}