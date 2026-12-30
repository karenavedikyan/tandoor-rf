import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import { loadIntakeCoordinatorB24UserId } from "./agents-b24-catalog";
import { orkB24Call } from "./b24-events/b24-read";
import type { Bitrix24TransportErrorCode, Bitrix24TransportResult } from "../bitrix24/types";
import { loadOrkConfig } from "./config";
import { OrkError } from "./errors";
import { assertClaimWritableByAgent } from "./claim-lifecycle";
import { assertAgentMayWriteClaim } from "./claim-manual-lead";
import { loadOrkSettings } from "./service";
import { parseClaimB24MessageInput, type ParsedClaimB24MessageInput } from "./validate";
import { subtaskStatusFromB24Failure, subtaskUnknownOutcomeMessage } from "./claim-subtasks";

type Db = Pool | PoolClient;

export type ClaimB24MessageStatus = "pending" | "posted" | "failed" | "unknown";

export type ClaimB24MessageRow = {
  id: string;
  claim_id: string;
  idempotency_key: string;
  target_b24_task_id: string;
  subtask_b24_task_id: string | null;
  text: string;
  normalized_text: string;
  b24_comment_id: string | null;
  status: ClaimB24MessageStatus;
  error_code: string | null;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
};

const MESSAGE_LOCK_NS = 0x6f726b5f6d7367; // "ork_msg"
const MESSAGE_SEMANTIC_LOCK_NS = 0x6f726b5f6d7365; // "ork_mse"

const MESSAGE_TEXT_DEDUP_SQL = `lower(trim(regexp_replace(regexp_replace(text, chr(160), ' ', 'g'), E'\\s+', ' ', 'g')))`;

/** Matches {@link MESSAGE_TEXT_DEDUP_SQL} in Postgres (incl. U+00A0 → space). */
export function normalizeB24MessageTextForDedup(text: string): string {
  return text
    .replace(/\u00A0/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("ru");
}

function advisoryParts(claimId: string, idempotencyKey: string): [number, number] {
  const hash = crypto.createHash("sha256").update(`${claimId}\n${idempotencyKey}`).digest();
  return [hash.readInt32BE(0), hash.readInt32BE(4)];
}

function semanticAdvisoryParts(claimId: string, targetB24TaskId: number, normalizedText: string): [number, number] {
  const hash = crypto
    .createHash("sha256")
    .update(`${claimId}\n${targetB24TaskId}\n${normalizedText}`)
    .digest();
  return [hash.readInt32BE(0), hash.readInt32BE(4)];
}

function rowFromDb(r: ClaimB24MessageRow): ClaimB24MessageRow {
  return r;
}

async function loadMessageRow(
  db: Db,
  claimId: string,
  idempotencyKey: string,
  forUpdate = false,
): Promise<ClaimB24MessageRow | null> {
  const res = await db.query<ClaimB24MessageRow>(
    `SELECT id::text, claim_id::text, idempotency_key, target_b24_task_id::text, subtask_b24_task_id::text,
            text, normalized_text, b24_comment_id::text, status, error_code, error_message, created_at, updated_at
       FROM ork_claim_b24_messages
      WHERE claim_id = $1::uuid AND idempotency_key = $2
      ${forUpdate ? "FOR UPDATE" : ""}`,
    [claimId, idempotencyKey],
  );
  const row = res.rows[0];
  return row ? rowFromDb(row) : null;
}

async function findActiveSemanticDuplicate(
  db: Db,
  claimId: string,
  targetB24TaskId: number,
  normalizedText: string,
  forUpdate = false,
): Promise<ClaimB24MessageRow | null> {
  const res = await db.query<ClaimB24MessageRow>(
    `SELECT id::text, claim_id::text, idempotency_key, target_b24_task_id::text, subtask_b24_task_id::text,
            text, normalized_text, b24_comment_id::text, status, error_code, error_message, created_at, updated_at
       FROM ork_claim_b24_messages
      WHERE claim_id = $1::uuid
        AND target_b24_task_id = $2
        AND ${MESSAGE_TEXT_DEDUP_SQL} = $3
        AND status IN ('pending', 'unknown', 'posted')
      ORDER BY created_at, id
      LIMIT 1
      ${forUpdate ? "FOR UPDATE" : ""}`,
    [claimId, targetB24TaskId, normalizedText],
  );
  const row = res.rows[0];
  return row ? rowFromDb(row) : null;
}

export function mapB24MessageToApi(row: ClaimB24MessageRow) {
  return {
    id: row.id,
    idempotency_key: row.idempotency_key,
    status: row.status,
    b24_comment_id: row.b24_comment_id ? Number(row.b24_comment_id) : null,
    text: row.text,
    target_b24_task_id: Number(row.target_b24_task_id),
    subtask_b24_task_id: row.subtask_b24_task_id ? Number(row.subtask_b24_task_id) : null,
    error:
      row.status === "failed" || row.status === "unknown"
        ? { code: row.error_code ?? row.status, message: row.error_message ?? "" }
        : null,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function parseCommentAddId(result: unknown): number | null {
  if (result === null || result === undefined) return null;
  if (typeof result === "number" && Number.isSafeInteger(result) && result > 0) return result;
  if (typeof result === "string" && /^\d+$/.test(result.trim())) {
    const n = Number(result.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  if (typeof result !== "object") return null;
  const top = result as Record<string, unknown>;
  const idRaw = top.ID ?? top.id ?? top.commentId ?? top.COMMENT_ID;
  if (typeof idRaw === "number" && Number.isSafeInteger(idRaw) && idRaw > 0) return idRaw;
  if (typeof idRaw === "string" && /^\d+$/.test(idRaw.trim())) {
    const n = Number(idRaw.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

async function assertClaimAllowsB24Messages(db: Db, claimId: string): Promise<void> {
  await assertClaimWritableByAgent(db, claimId);
  await assertAgentMayWriteClaim(db, claimId);
  const full = await db.query<{ closed_at: Date | null; test_mode: boolean }>(
    `SELECT closed_at, test_mode FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const c = full.rows[0];
  if (!c) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  if (c.closed_at) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
  const settings = await loadOrkSettings(db);
  if (c.test_mode || settings.globalTestMode) {
    throw new OrkError(409, "CLAIM_TEST_MODE", "Тестовая рекламация: сообщения в Битрикс24 недоступны.");
  }
}

async function resolveTargetTaskId(
  db: Db,
  claimId: string,
  claimB24TaskId: number,
  input: ParsedClaimB24MessageInput,
): Promise<{ targetB24TaskId: number; subtaskB24TaskId: number | null }> {
  if (input.subtask_b24_task_id == null) {
    return { targetB24TaskId: claimB24TaskId, subtaskB24TaskId: null };
  }
  const r = await db.query<{ b24_task_id: string }>(
    `SELECT b24_task_id::text FROM ork_claim_subtasks
      WHERE claim_id = $1::uuid AND b24_task_id = $2 AND status = 'created'
      LIMIT 1`,
    [claimId, input.subtask_b24_task_id],
  );
  if (!r.rows[0]?.b24_task_id) {
    throw new OrkError(
      422,
      "SUBTASK_NOT_FOUND",
      "Подзадача не принадлежит этой рекламации или ещё не создана в Битрикс24.",
    );
  }
  return { targetB24TaskId: input.subtask_b24_task_id, subtaskB24TaskId: input.subtask_b24_task_id };
}

function previewWorkText(text: string, max = 120): string {
  const t = text.trim().replace(/\s+/g, " ");
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

async function insertMessageWorkEvent(
  db: Db,
  claimId: string,
  timelineText: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload, agent_code)
     VALUES ($1::uuid, 'agent_log', $2, 'ИИ-агент ОРК', $3::jsonb, 'coordinator')`,
    [claimId, timelineText.slice(0, 4000), JSON.stringify(payload)],
  );
}

async function markStalePendingUnknown(
  db: Db,
  claimId: string,
  row: ClaimB24MessageRow,
  idempotencyKey: string,
): Promise<ClaimB24MessageRow> {
  const message = subtaskUnknownOutcomeMessage("STALE_PENDING");
  await db.query(
    `UPDATE ork_claim_b24_messages
        SET status = 'unknown', error_code = 'STALE_PENDING', error_message = $2, updated_at = NOW()
      WHERE id = $1::uuid AND status = 'pending'`,
    [row.id, message],
  );
  await insertMessageWorkEvent(db, claimId, "Сообщение в Битрикс24: предыдущая попытка не завершилась.", {
    message_id: row.id,
    idempotency_key: idempotencyKey,
    status: "unknown",
    error_code: "STALE_PENDING",
  });
  const updated = await loadMessageRow(db, claimId, idempotencyKey);
  return updated ?? { ...row, status: "unknown", error_code: "STALE_PENDING", error_message: message };
}

function messageStatusFromB24Failure(code: Bitrix24TransportErrorCode): Exclude<ClaimB24MessageStatus, "pending" | "posted"> {
  return subtaskStatusFromB24Failure(code);
}

export async function isCabinetOutboundB24Comment(
  db: Db,
  targetB24TaskId: number,
  commentId: number,
): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM ork_claim_b24_messages
      WHERE target_b24_task_id = $1 AND b24_comment_id = $2 AND status = 'posted'
      LIMIT 1`,
    [targetB24TaskId, commentId],
  );
  return Boolean(r.rows[0]);
}

export async function createClaimB24Message(
  pool: Pool,
  b24TaskId: number,
  idempotencyKey: string,
  rawBody: unknown,
): Promise<{ status: number; body: unknown }> {
  const config = loadOrkConfig();
  if (!config.b24SubtasksEnabled) {
    throw new OrkError(503, "FEATURE_DISABLED", "Сообщения в Битрикс24 отключены.");
  }
  const input = parseClaimB24MessageInput(rawBody);

  const claimRow = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [
    b24TaskId,
  ]);
  const claimId = claimRow.rows[0]?.id;
  if (!claimId) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");

  await assertClaimAllowsB24Messages(pool, claimId);
  const { targetB24TaskId, subtaskB24TaskId } = await resolveTargetTaskId(pool, claimId, b24TaskId, input);
  const coordinatorB24 = await loadIntakeCoordinatorB24UserId(pool);
  if (!coordinatorB24) {
    throw new OrkError(503, "B24_COORDINATOR_MISSING", "Координатор не привязан к Битрикс24.");
  }

  const normalizedText = normalizeB24MessageTextForDedup(input.text);
  const [semHi, semLo] = semanticAdvisoryParts(claimId, targetB24TaskId, normalizedText);
  const semLockA = MESSAGE_SEMANTIC_LOCK_NS ^ semHi;
  const [lockHi, lockLo] = advisoryParts(claimId, idempotencyKey);
  const lockA = MESSAGE_LOCK_NS ^ lockHi;
  const client = await pool.connect();
  let finalRow: ClaimB24MessageRow | null = null;
  try {
    await client.query(`SELECT pg_advisory_lock($1::integer, $2::integer)`, [semLockA, semLo]);
    await client.query(`SELECT pg_advisory_lock($1::integer, $2::integer)`, [lockA, lockLo]);

    await client.query("BEGIN");
    let ownsPending = false;
    try {
      const locked = await loadMessageRow(client, claimId, idempotencyKey, true);
      if (!locked) {
        const semanticDup = await findActiveSemanticDuplicate(
          client,
          claimId,
          targetB24TaskId,
          normalizedText,
          true,
        );
        if (semanticDup) {
          await client.query("COMMIT");
          throw new OrkError(409, "DUPLICATE_MESSAGE", "Такое сообщение в эту задачу Битрикс24 уже отправляется или отправлено.", {
            message: mapB24MessageToApi(semanticDup),
          });
        }
        await client.query(
          `INSERT INTO ork_claim_b24_messages (
             claim_id, idempotency_key, target_b24_task_id, subtask_b24_task_id, text, normalized_text, status
           ) VALUES ($1::uuid, $2, $3, $4, $5, $6, 'pending')`,
          [claimId, idempotencyKey, targetB24TaskId, subtaskB24TaskId, input.text, normalizedText],
        );
        ownsPending = true;
        finalRow = (await loadMessageRow(client, claimId, idempotencyKey, true))!;
      } else if (locked.status === "pending") {
        finalRow = await markStalePendingUnknown(client, claimId, locked, idempotencyKey);
        await client.query("COMMIT");
        return { status: 200, body: mapB24MessageToApi(finalRow) };
      } else {
        finalRow = locked;
        await client.query("COMMIT");
        const httpStatus = finalRow.status === "posted" ? 201 : 200;
        return { status: httpStatus, body: mapB24MessageToApi(finalRow) };
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    if (!ownsPending || !finalRow || finalRow.status !== "pending") {
      throw new OrkError(500, "INTERNAL", "Состояние сообщения неожиданно.");
    }

    let b24: Bitrix24TransportResult;
    try {
      b24 = await orkB24Call(
        "task.commentitem.add",
        {
          TASKID: targetB24TaskId,
          FIELDS: {
            POST_MESSAGE: input.text,
            AUTHOR_ID: coordinatorB24,
          },
        },
        { maxAttempts: 1 },
      );
    } catch {
      b24 = { ok: false, code: "NETWORK_ERROR", message: "transport exception", retryable: true };
    }

    await client.query("BEGIN");
    try {
      const row = await loadMessageRow(client, claimId, idempotencyKey, true);
      if (!row || row.status !== "pending") {
        await client.query("COMMIT");
        finalRow = row ?? finalRow;
      } else if (b24.ok) {
        const newCommentId = parseCommentAddId(b24.result);
        if (!newCommentId) {
          await client.query(
            `UPDATE ork_claim_b24_messages
                SET status = 'unknown', error_code = 'INVALID_ENVELOPE', error_message = $2, updated_at = NOW()
              WHERE id = $1::uuid`,
            [row.id, "Не удалось прочитать ID комментария Битрикс24."],
          );
          await insertMessageWorkEvent(client, claimId, "Не удалось отправить сообщение в Битрикс24: неясный ответ.", {
            message_id: row.id,
            idempotency_key: idempotencyKey,
            status: "unknown",
          });
        } else {
          await client.query(
            `UPDATE ork_claim_b24_messages
                SET status = 'posted', b24_comment_id = $2, updated_at = NOW(), error_code = NULL, error_message = NULL
              WHERE id = $1::uuid`,
            [row.id, newCommentId],
          );
          const preview = previewWorkText(input.text);
          const timeline =
            subtaskB24TaskId != null
              ? `Сообщение в подзадачу Б24 №${subtaskB24TaskId}: ${preview}`
              : `Сообщение в задачу Битрикс24: ${preview}`;
          await insertMessageWorkEvent(client, claimId, timeline, {
            message_id: row.id,
            b24_comment_id: newCommentId,
            target_b24_task_id: targetB24TaskId,
            subtask_b24_task_id: subtaskB24TaskId,
            idempotency_key: idempotencyKey,
            status: "posted",
          });
        }
        await client.query("COMMIT");
        finalRow = (await loadMessageRow(client, claimId, idempotencyKey)) ?? row;
      } else {
        const status = messageStatusFromB24Failure(b24.code);
        const message =
          status === "unknown"
            ? subtaskUnknownOutcomeMessage(b24.code)
            : b24.message || "Ошибка Битрикс24.";
        await client.query(
          `UPDATE ork_claim_b24_messages
              SET status = $2, error_code = $3, error_message = $4, updated_at = NOW()
            WHERE id = $1::uuid`,
          [row.id, status, b24.code, message.slice(0, 2000)],
        );
        await insertMessageWorkEvent(
          client,
          claimId,
          `Не удалось отправить сообщение в Битрикс24: ${message.slice(0, 500)}`,
          { message_id: row.id, idempotency_key: idempotencyKey, status, error_code: b24.code },
        );
        await client.query("COMMIT");
        finalRow = (await loadMessageRow(client, claimId, idempotencyKey)) ?? row;
      }
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.query(`SELECT pg_advisory_unlock($1::integer, $2::integer)`, [lockA, lockLo]).catch(() => undefined);
    await client.query(`SELECT pg_advisory_unlock($1::integer, $2::integer)`, [semLockA, semLo]).catch(() => undefined);
    client.release();
  }

  if (!finalRow) throw new OrkError(500, "INTERNAL", "Запись сообщения не найдена.");
  const httpStatus = finalRow.status === "posted" ? 201 : finalRow.status === "failed" ? 502 : 200;
  return { status: httpStatus, body: mapB24MessageToApi(finalRow) };
}