import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import { buildTaskPortalUrl } from "../bitrix24/tasks/portal-url";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";
import { loadIntakeCoordinatorB24UserId } from "./agents-b24-catalog";
import { loadedBitrixConfig, orkB24Call } from "./b24-events/b24-read";
import { taskRecord } from "./b24-events/task-fetch";
import type { Bitrix24TransportErrorCode, Bitrix24TransportResult } from "../bitrix24/types";
import { loadOrkConfig } from "./config";
import { OrkError } from "./errors";
import { assertClaimWritableByAgent } from "./claim-lifecycle";
import { assertAgentMayWriteClaim } from "./claim-manual-lead";
import { loadOrkSettings } from "./service";
import { parseClaimSubtaskInput, type ParsedClaimSubtaskInput } from "./validate";
import { writeOrkAudit } from "./audit";

type Db = Pool | PoolClient;

export type ClaimSubtaskStatus = "pending" | "created" | "failed" | "unknown";

export type ClaimSubtaskRow = {
  id: string;
  claim_id: string;
  idempotency_key: string;
  b24_task_id: string | null;
  assignee_b24_user_id: string;
  assignee_agent_code: string | null;
  assignee_user_id: string | null;
  assignee_label: string;
  title: string;
  description: string;
  deadline_at: Date | null;
  attachment_ids: string[];
  status: ClaimSubtaskStatus;
  error_code: string | null;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
};

const SUBTASK_LOCK_NS = 0x6f726b5f737562; // "ork_sub"
const SUBTASK_SEMANTIC_LOCK_NS = 0x6f726b5f73656d; // "ork_sem"
const CLAIM_TASK_ACCESS_LOCK_NS = 0x6f726b5f6361; // "ork_ca"

export type ClaimTaskAccess = "already" | "granted" | "failed";

export const CLAIM_MATERIALS_LINE_PREFIX = "Все материалы: ";

/** Matches {@link SUBTASK_TITLE_DEDUP_SQL} in Postgres (incl. U+00A0 → space). */
export function normalizeSubtaskTitleForDedup(title: string): string {
  return title
    .replace(/\u00A0/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("ru");
}

const SUBTASK_TITLE_DEDUP_SQL = `lower(trim(regexp_replace(regexp_replace(title, chr(160), ' ', 'g'), E'\\s+', ' ', 'g')))`;

const DEFINITE_B24_FAILURE_CODES = new Set<Bitrix24TransportErrorCode>([
  "METHOD_NOT_ALLOWED",
  "HOST_BLOCKED",
  "REDIRECT_BLOCKED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "API_ERROR",
]);

/** failed — только явный отказ Б24 или запрос, который точно не ушёл на портал; иначе unknown. */
export function subtaskStatusFromB24Failure(code: Bitrix24TransportErrorCode): Exclude<ClaimSubtaskStatus, "pending" | "created"> {
  return DEFINITE_B24_FAILURE_CODES.has(code) ? "failed" : "unknown";
}

export function subtaskUnknownOutcomeMessage(code: string): string {
  if (code === "STALE_PENDING") {
    return "Предыдущая попытка создания подзадачи не завершилась; сначала проверьте задачу в Битрикс24.";
  }
  return "Ответ Битрикс24 не получен или неясен; не создавайте дубль с новым ключом, пока не проверите задачу в Битрикс24.";
}

export function formatB24SubtaskWebdavFileIds(diskFileIds: number[]): string[] {
  const out: string[] = [];
  for (const id of diskFileIds) {
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    out.push(`n${id}`);
  }
  return out;
}

function advisoryParts(claimId: string, idempotencyKey: string): [number, number] {
  const hash = crypto.createHash("sha256").update(`${claimId}\n${idempotencyKey}`).digest();
  const hi = hash.readInt32BE(0);
  const lo = hash.readInt32BE(4);
  return [hi, lo];
}

function semanticAdvisoryParts(claimId: string, assigneeB24UserId: number, normalizedTitle: string): [number, number] {
  const hash = crypto
    .createHash("sha256")
    .update(`${claimId}\n${assigneeB24UserId}\n${normalizedTitle}`)
    .digest();
  const hi = hash.readInt32BE(0);
  const lo = hash.readInt32BE(4);
  return [hi, lo];
}

function claimAccessLockParts(claimId: string): [number, number] {
  const hash = crypto.createHash("sha256").update(claimId).digest();
  return [CLAIM_TASK_ACCESS_LOCK_NS ^ hash.readInt32BE(0), hash.readInt32BE(4)];
}

function readTaskField(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (key in record) return record[key];
    const lower = key.toLowerCase();
    if (lower in record) return record[lower];
    const upper = key.toUpperCase();
    if (upper in record) return record[upper];
  }
  return undefined;
}

function parseTaskUserId(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(String(raw).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function taskRecordHasField(record: Record<string, unknown>, keys: string[]): boolean {
  for (const key of keys) {
    if (key in record) return true;
    const lower = key.toLowerCase();
    if (lower in record) return true;
    const upper = key.toUpperCase();
    if (upper in record) return true;
  }
  return false;
}

/** null — значение поля не массив и не объект (нельзя безопасно делать update). */
function parseTaskUserIdListValue(raw: unknown): number[] | null {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) {
    const out: number[] = [];
    for (const item of raw) {
      const n = parseTaskUserId(item);
      if (n !== null) out.push(n);
    }
    return out;
  }
  if (typeof raw === "object") {
    return Object.values(raw as Record<string, unknown>)
      .map((v) => parseTaskUserId(v))
      .filter((n): n is number => n !== null);
  }
  return null;
}

function parseTaskUserIdList(record: Record<string, unknown>, keys: string[]): number[] | null {
  return parseTaskUserIdListValue(readTaskField(record, keys));
}

type ClaimTaskParticipants = {
  createdById: number | null;
  responsibleId: number | null;
  accompliceIds: number[];
  auditorIds: number[];
};

/** Returns null when auditor/accomplice lists are absent from the task record (unsafe to update). */
export function parseClaimTaskParticipantsFromRecord(
  record: Record<string, unknown>,
): ClaimTaskParticipants | null {
  if (!taskRecordHasField(record, ["accomplices", "ACCOMPLICES"])) return null;
  if (!taskRecordHasField(record, ["auditors", "AUDITORS"])) return null;
  const accompliceIds = parseTaskUserIdList(record, ["accomplices", "ACCOMPLICES"]);
  const auditorIds = parseTaskUserIdList(record, ["auditors", "AUDITORS"]);
  if (accompliceIds === null || auditorIds === null) return null;
  return {
    createdById: parseTaskUserId(readTaskField(record, ["createdBy", "CREATED_BY"])),
    responsibleId: parseTaskUserId(readTaskField(record, ["responsibleId", "RESPONSIBLE_ID"])),
    accompliceIds,
    auditorIds,
  };
}

export function buildClaimMaterialsPortalLine(
  claimB24TaskId: number,
  assigneeB24UserId: number,
): string | null {
  const config = loadedBitrixConfig();
  const portalPublic = process.env.BITRIX24_PORTAL_PUBLIC_URL?.trim() ?? null;
  if (!config) return null;
  const url = buildTaskPortalUrl(
    config.portalHost,
    portalPublic,
    String(claimB24TaskId),
    String(assigneeB24UserId),
  );
  if (!url) return null;
  return `${CLAIM_MATERIALS_LINE_PREFIX}${url}`;
}

export function appendClaimMaterialsToSubtaskDescription(
  agentDescription: string,
  claimB24TaskId: number,
  assigneeB24UserId: number,
): string {
  const line = buildClaimMaterialsPortalLine(claimB24TaskId, assigneeB24UserId);
  if (!line) return agentDescription;
  const base = agentDescription.trimEnd();
  return base ? `${base}\n${line}` : line;
}

export function assigneeHasClaimTaskAccess(
  assigneeB24UserId: number,
  createdById: number | null,
  responsibleId: number | null,
  accompliceIds: number[],
  auditorIds: number[],
): boolean {
  if (createdById === assigneeB24UserId) return true;
  if (responsibleId === assigneeB24UserId) return true;
  if (accompliceIds.includes(assigneeB24UserId)) return true;
  if (auditorIds.includes(assigneeB24UserId)) return true;
  return false;
}

export function mergeAuditorIds(existing: number[], assigneeB24UserId: number): number[] {
  const out = [...existing];
  if (!out.includes(assigneeB24UserId)) out.push(assigneeB24UserId);
  return out;
}

async function fetchClaimTaskParticipants(claimB24TaskId: number): Promise<ClaimTaskParticipants | null> {
  const res = await orkB24Call(
    "tasks.task.get",
    {
      taskId: claimB24TaskId,
      select: ["ID", "CREATED_BY", "RESPONSIBLE_ID", "ACCOMPLICES", "AUDITORS"],
    },
    { maxAttempts: 1 },
  );
  if (!res.ok) return null;
  const record = taskRecord(res.result);
  if (!record) return null;
  return parseClaimTaskParticipantsFromRecord(record);
}

async function insertClaimTaskAccessFailureEvent(
  db: Db,
  claimId: string,
  assigneeLabel: string,
  assigneeB24UserId: number,
  claimB24TaskId: number,
  reason: string,
): Promise<void> {
  const text = `Не удалось дать доступ к задаче рекламации: ${assigneeLabel}`;
  await db.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload, agent_code)
     VALUES ($1::uuid, 'agent_log', $2, 'ИИ-агент ОРК', $3::jsonb, 'coordinator')`,
    [
      claimId,
      text.slice(0, 4000),
      JSON.stringify({
        claim_task_access: "failed",
        assignee_b24_user_id: assigneeB24UserId,
        claim_b24_task_id: claimB24TaskId,
        reason: reason.slice(0, 200),
      }),
    ],
  );
}

async function grantAssigneeAccessToClaimTask(
  db: Db,
  claimId: string,
  claimB24TaskId: number,
  assigneeB24UserId: number,
  assigneeLabel: string,
): Promise<ClaimTaskAccess> {
  const participants = await fetchClaimTaskParticipants(claimB24TaskId);
  if (!participants) {
    await insertClaimTaskAccessFailureEvent(db, claimId, assigneeLabel, assigneeB24UserId, claimB24TaskId, "read_failed");
    await writeOrkAudit(db, {
      channel: "agent_api",
      action: "b24.claim_task_access_failed",
      target: String(claimB24TaskId),
      details: { claim_id: claimId, assignee_b24_user_id: assigneeB24UserId, stage: "read" },
    });
    return "failed";
  }
  if (
    assigneeHasClaimTaskAccess(
      assigneeB24UserId,
      participants.createdById,
      participants.responsibleId,
      participants.accompliceIds,
      participants.auditorIds,
    )
  ) {
    return "already";
  }
  const auditors = mergeAuditorIds(participants.auditorIds, assigneeB24UserId);
  const update = await orkB24Call(
    "tasks.task.update",
    { taskId: claimB24TaskId, fields: { AUDITORS: auditors } },
    { maxAttempts: 1 },
  );
  if (!update.ok) {
    await insertClaimTaskAccessFailureEvent(
      db,
      claimId,
      assigneeLabel,
      assigneeB24UserId,
      claimB24TaskId,
      update.code,
    );
    await writeOrkAudit(db, {
      channel: "agent_api",
      action: "b24.claim_task_access_failed",
      target: String(claimB24TaskId),
      details: { claim_id: claimId, assignee_b24_user_id: assigneeB24UserId, stage: "update", code: update.code },
    });
    return "failed";
  }
  await writeOrkAudit(db, {
    channel: "agent_api",
    action: "b24.claim_task_access_granted",
    target: String(claimB24TaskId),
    details: { claim_id: claimId, assignee_b24_user_id: assigneeB24UserId },
  });
  return "granted";
}

async function withClaimTaskAccessLock<T>(client: PoolClient, claimId: string, fn: () => Promise<T>): Promise<T> {
  const [hi, lo] = claimAccessLockParts(claimId);
  await client.query(`SELECT pg_advisory_lock($1::integer, $2::integer)`, [hi, lo]);
  try {
    return await fn();
  } finally {
    await client.query(`SELECT pg_advisory_unlock($1::integer, $2::integer)`, [hi, lo]).catch(() => undefined);
  }
}

async function ensureAssigneeClaimTaskAccess(
  client: PoolClient,
  claimId: string,
  claimB24TaskId: number,
  row: ClaimSubtaskRow,
): Promise<ClaimTaskAccess | null> {
  if (row.status !== "created") return null;
  const assigneeId = Number(row.assignee_b24_user_id);
  if (!Number.isSafeInteger(assigneeId) || assigneeId <= 0) return "failed";
  return withClaimTaskAccessLock(client, claimId, () =>
    grantAssigneeAccessToClaimTask(client, claimId, claimB24TaskId, assigneeId, row.assignee_label),
  );
}

async function findActiveSemanticDuplicate(
  db: Db,
  claimId: string,
  assigneeB24UserId: number,
  normalizedTitle: string,
  forUpdate = false,
): Promise<ClaimSubtaskRow | null> {
  const res = await db.query<ClaimSubtaskRow>(
    `SELECT id::text, claim_id::text, idempotency_key, b24_task_id::text, assignee_b24_user_id::text,
            assignee_agent_code, assignee_user_id::text, assignee_label, title, description, deadline_at,
            attachment_ids, status, error_code, error_message, created_at, updated_at, completed_at
       FROM ork_claim_subtasks
      WHERE claim_id = $1::uuid
        AND assignee_b24_user_id = $2
        AND ${SUBTASK_TITLE_DEDUP_SQL} = $3
        AND status IN ('pending', 'unknown', 'created')
      ORDER BY created_at, id
      LIMIT 1
      ${forUpdate ? "FOR UPDATE" : ""}`,
    [claimId, assigneeB24UserId, normalizedTitle],
  );
  const row = res.rows[0];
  if (!row) return null;
  const attachmentIds = Array.isArray(row.attachment_ids) ? (row.attachment_ids as string[]) : [];
  return rowFromDb({ ...row, attachment_ids: attachmentIds });
}

function rowFromDb(r: ClaimSubtaskRow): ClaimSubtaskRow {
  return r;
}

async function loadSubtaskRow(
  db: Db,
  claimId: string,
  idempotencyKey: string,
  forUpdate = false,
): Promise<ClaimSubtaskRow | null> {
  const res = await db.query<ClaimSubtaskRow>(
    `SELECT id::text, claim_id::text, idempotency_key, b24_task_id::text, assignee_b24_user_id::text,
            assignee_agent_code, assignee_user_id::text, assignee_label, title, description, deadline_at,
            attachment_ids, status, error_code, error_message, created_at, updated_at, completed_at
       FROM ork_claim_subtasks
      WHERE claim_id = $1::uuid AND idempotency_key = $2
      ${forUpdate ? "FOR UPDATE" : ""}`,
    [claimId, idempotencyKey],
  );
  const row = res.rows[0];
  if (!row) return null;
  const attachmentIds = Array.isArray(row.attachment_ids)
    ? (row.attachment_ids as string[])
    : (typeof row.attachment_ids === "object" && row.attachment_ids !== null
        ? (row.attachment_ids as unknown as string[])
        : []);
  return rowFromDb({ ...row, attachment_ids: attachmentIds });
}

export function mapSubtaskToApi(row: ClaimSubtaskRow, claimTaskAccess?: ClaimTaskAccess | null) {
  return {
    id: row.id,
    idempotency_key: row.idempotency_key,
    status: row.status,
    b24_task_id: row.b24_task_id ? Number(row.b24_task_id) : null,
    title: row.title,
    description: row.description,
    deadline_at: row.deadline_at ? row.deadline_at.toISOString() : null,
    assignee: {
      b24_user_id: Number(row.assignee_b24_user_id),
      agent_code: row.assignee_agent_code,
      user_id: row.assignee_user_id,
      label: row.assignee_label,
    },
    attachment_ids: row.attachment_ids,
    ...(claimTaskAccess ? { claim_task_access: claimTaskAccess } : {}),
    error:
      row.status === "failed" || row.status === "unknown"
        ? { code: row.error_code ?? row.status, message: row.error_message ?? "" }
        : null,
    completed_at: row.completed_at ? row.completed_at.toISOString() : null,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function parseTaskAddId(result: unknown): number | null {
  if (result === null || result === undefined) return null;
  if (typeof result === "number" && Number.isSafeInteger(result) && result > 0) return result;
  if (typeof result === "string" && /^\d+$/.test(result.trim())) {
    const n = Number(result.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  if (typeof result !== "object") return null;
  const top = result as Record<string, unknown>;
  const task = top.task ?? top.TASK ?? top;
  if (!task || typeof task !== "object") return null;
  const rec = task as Record<string, unknown>;
  const idRaw = rec.id ?? rec.ID;
  if (typeof idRaw === "number" && Number.isSafeInteger(idRaw) && idRaw > 0) return idRaw;
  if (typeof idRaw === "string" && /^\d+$/.test(idRaw.trim())) {
    const n = Number(idRaw.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

async function resolveAssignee(
  db: Db,
  assignee: ParsedClaimSubtaskInput["assignee"],
): Promise<{ b24UserId: number; label: string; agentCode: string | null; userId: string | null }> {
  if (assignee.kind === "agent") {
    const r = await db.query<{ b24_user_id: string | null; title: string }>(
      `SELECT b24_user_id::text, title FROM ork_agents
        WHERE code = $1 AND section = 'ork' AND active LIMIT 1`,
      [assignee.agent_code],
    );
    const raw = r.rows[0]?.b24_user_id;
    if (!raw) {
      throw new OrkError(
        422,
        "ASSIGNEE_UNLINKED",
        `У агента «${assignee.agent_code}» нет привязки к сотруднику Битрикс24 в ЛК.`,
      );
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new OrkError(422, "ASSIGNEE_UNLINKED", "Некорректная привязка агента к Битрикс24.");
    }
    return { b24UserId: n, label: r.rows[0]!.title, agentCode: assignee.agent_code, userId: null };
  }
  const r = await db.query<{ full_name: string; b24: string | null }>(
    `SELECT u.full_name, ${EFFECTIVE_USER_B24_SQL}::text AS b24
       FROM users u
       LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active
      WHERE u.id = $1::uuid AND u.status = 'active'`,
    [assignee.user_id],
  );
  const row = r.rows[0];
  if (!row?.b24) {
    throw new OrkError(
      422,
      "ASSIGNEE_UNLINKED",
      "У выбранного сотрудника ЛК нет ID пользователя Битрикс24.",
    );
  }
  const n = Number(row.b24);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new OrkError(422, "ASSIGNEE_UNLINKED", "Некорректный ID Битрикс24 у сотрудника ЛК.");
  }
  return { b24UserId: n, label: row.full_name, agentCode: null, userId: assignee.user_id };
}

async function loadValidatedAttachments(
  db: Db,
  claimId: string,
  attachmentIds: string[],
): Promise<Array<{ id: string; b24_file_id: number }>> {
  if (!attachmentIds.length) return [];
  const r = await db.query<{ id: string; b24_file_id: string | null }>(
    `SELECT id::text, b24_file_id::text FROM ork_claim_attachments
      WHERE claim_id = $1::uuid AND id = ANY($2::uuid[])`,
    [claimId, attachmentIds],
  );
  const byId = new Map(r.rows.map((row) => [row.id, row]));
  const out: Array<{ id: string; b24_file_id: number }> = [];
  for (const id of attachmentIds) {
    const row = byId.get(id);
    if (!row) {
      throw new OrkError(422, "ATTACHMENT_NOT_FOUND", "Вложение не принадлежит этой рекламации.");
    }
    if (!row.b24_file_id) {
      throw new OrkError(
        422,
        "ATTACHMENT_NOT_ON_DISK",
        "Вложение загружено в ЛК и ещё не связано с Диском Битрикс24; его нельзя приложить к подзадаче.",
      );
    }
    const n = Number(row.b24_file_id);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new OrkError(422, "ATTACHMENT_NOT_ON_DISK", "Некорректный идентификатор файла Битрикс24.");
    }
    out.push({ id, b24_file_id: n });
  }
  return out;
}

async function assertClaimAllowsSubtasks(db: Db, claimId: string, b24TaskId: number): Promise<void> {
  const row = await assertClaimWritableByAgent(db, claimId);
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
    throw new OrkError(409, "CLAIM_TEST_MODE", "Тестовая рекламация: подзадачи в Битрикс24 недоступны.");
  }
  void row;
  void b24TaskId;
}

async function markStalePendingUnknown(
  db: Db,
  claimId: string,
  row: ClaimSubtaskRow,
  idempotencyKey: string,
): Promise<ClaimSubtaskRow> {
  const message = subtaskUnknownOutcomeMessage("STALE_PENDING");
  await db.query(
    `UPDATE ork_claim_subtasks
        SET status = 'unknown', error_code = 'STALE_PENDING', error_message = $2, updated_at = NOW()
      WHERE id = $1::uuid AND status = 'pending'`,
    [row.id, message],
  );
  await insertSubtaskEvent(db, claimId, "b24_subtask_failed", "Подзадача в Битрикс24: предыдущая попытка не завершилась.", {
    subtask_id: row.id,
    idempotency_key: idempotencyKey,
    status: "unknown",
    error_code: "STALE_PENDING",
  });
  const updated = await loadSubtaskRow(db, claimId, idempotencyKey);
  return updated ?? { ...row, status: "unknown", error_code: "STALE_PENDING", error_message: message };
}

async function insertSubtaskEvent(
  db: Db,
  claimId: string,
  kind: "b24_subtask_created" | "b24_subtask_failed",
  text: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload, agent_code)
     VALUES ($1::uuid, $2, $3, 'ИИ-агент ОРК', $4::jsonb, 'coordinator')`,
    [claimId, kind, text.slice(0, 4000), JSON.stringify(payload)],
  );
}

export async function listClaimSubtasksForApi(db: Db, claimId: string): Promise<ClaimSubtaskRow[]> {
  const r = await db.query<ClaimSubtaskRow>(
    `SELECT id::text, claim_id::text, idempotency_key, b24_task_id::text, assignee_b24_user_id::text,
            assignee_agent_code, assignee_user_id::text, assignee_label, title, description, deadline_at,
            attachment_ids, status, error_code, error_message, created_at, updated_at, completed_at
       FROM ork_claim_subtasks WHERE claim_id = $1::uuid ORDER BY created_at, id`,
    [claimId],
  );
  return r.rows.map((row) => {
    const attachmentIds = Array.isArray(row.attachment_ids) ? (row.attachment_ids as string[]) : [];
    return { ...row, attachment_ids: attachmentIds };
  });
}

export async function createClaimSubtask(
  pool: Pool,
  b24TaskId: number,
  idempotencyKey: string,
  rawBody: unknown,
): Promise<{ status: number; body: unknown }> {
  const config = loadOrkConfig();
  if (!config.b24SubtasksEnabled) {
    throw new OrkError(503, "FEATURE_DISABLED", "Создание подзадач Битрикс24 отключено.");
  }
  const input = parseClaimSubtaskInput(rawBody);

  const claimRow = await pool.query<{ id: string }>(
    `SELECT id::text FROM ork_claims WHERE b24_task_id = $1`,
    [b24TaskId],
  );
  const claimId = claimRow.rows[0]?.id;
  if (!claimId) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");

  await assertClaimAllowsSubtasks(pool, claimId, b24TaskId);
  const assignee = await resolveAssignee(pool, input.assignee);
  const attachments = await loadValidatedAttachments(pool, claimId, input.attachment_ids);
  const coordinatorB24 = await loadIntakeCoordinatorB24UserId(pool);
  if (!coordinatorB24) {
    throw new OrkError(503, "B24_COORDINATOR_MISSING", "Координатор не привязан к Битрикс24.");
  }

  const attachmentIdList = attachments.map((a) => a.id);
  const webdav = formatB24SubtaskWebdavFileIds(attachments.map((a) => a.b24_file_id));

  const normalizedTitle = normalizeSubtaskTitleForDedup(input.title);
  const [semHi, semLo] = semanticAdvisoryParts(claimId, assignee.b24UserId, normalizedTitle);
  const semLockA = SUBTASK_SEMANTIC_LOCK_NS ^ semHi;
  const [lockHi, lockLo] = advisoryParts(claimId, idempotencyKey);
  const lockA = SUBTASK_LOCK_NS ^ lockHi;
  const client = await pool.connect();
  let finalRow: ClaimSubtaskRow | null = null;
  let claimTaskAccess: ClaimTaskAccess | null = null;
  try {
    await client.query(`SELECT pg_advisory_lock($1::integer, $2::integer)`, [semLockA, semLo]);
    await client.query(`SELECT pg_advisory_lock($1::integer, $2::integer)`, [lockA, lockLo]);

    await client.query("BEGIN");
    let ownsPending = false;
    try {
      const locked = await loadSubtaskRow(client, claimId, idempotencyKey, true);
      if (!locked) {
        const semanticDup = await findActiveSemanticDuplicate(
          client,
          claimId,
          assignee.b24UserId,
          normalizedTitle,
          true,
        );
        if (semanticDup) {
          await client.query("COMMIT");
          throw new OrkError(
            409,
            "DUPLICATE_SUBTASK",
            "Подзадача с тем же исполнителем и названием уже создаётся или создана.",
            { subtask: mapSubtaskToApi(semanticDup) },
          );
        }
        await client.query(
          `INSERT INTO ork_claim_subtasks (
             claim_id, idempotency_key, assignee_b24_user_id, assignee_agent_code, assignee_user_id, assignee_label,
             title, description, deadline_at, attachment_ids, status
           ) VALUES ($1::uuid, $2, $3, $4, $5::uuid, $6, $7, $8, $9, $10::jsonb, 'pending')`,
          [
            claimId,
            idempotencyKey,
            assignee.b24UserId,
            assignee.agentCode,
            assignee.userId,
            assignee.label.slice(0, 255),
            input.title,
            input.description,
            input.deadline,
            JSON.stringify(attachmentIdList),
          ],
        );
        ownsPending = true;
        finalRow = (await loadSubtaskRow(client, claimId, idempotencyKey, true))!;
      } else if (locked.status === "pending") {
        finalRow = await markStalePendingUnknown(client, claimId, locked, idempotencyKey);
        await client.query("COMMIT");
        return { status: 200, body: mapSubtaskToApi(finalRow) };
      } else {
        finalRow = locked;
        await client.query("COMMIT");
        claimTaskAccess = await ensureAssigneeClaimTaskAccess(client, claimId, b24TaskId, finalRow);
        const httpStatus = finalRow.status === "created" ? 201 : 200;
        return { status: httpStatus, body: mapSubtaskToApi(finalRow, claimTaskAccess) };
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    if (!ownsPending || !finalRow || finalRow.status !== "pending") {
      throw new OrkError(500, "INTERNAL", "Состояние подзадачи неожиданно.");
    }

    const fields: Record<string, unknown> = {
      TITLE: input.title,
      DESCRIPTION: appendClaimMaterialsToSubtaskDescription(input.description, b24TaskId, assignee.b24UserId),
      RESPONSIBLE_ID: assignee.b24UserId,
      PARENT_ID: b24TaskId,
      CREATED_BY: coordinatorB24,
    };
    if (input.deadline) fields.DEADLINE = input.deadline;
    if (webdav.length) fields.UF_TASK_WEBDAV_FILES = webdav;

    let b24: Bitrix24TransportResult;
    try {
      b24 = await orkB24Call("tasks.task.add", { fields }, { maxAttempts: 1 });
    } catch {
      b24 = { ok: false, code: "NETWORK_ERROR", message: "transport exception", retryable: true };
    }

    await client.query("BEGIN");
    try {
      const row = await loadSubtaskRow(client, claimId, idempotencyKey, true);
      if (!row || row.status !== "pending") {
        await client.query("COMMIT");
        finalRow = row ?? finalRow;
      } else if (b24.ok) {
        const newId = parseTaskAddId(b24.result);
        if (!newId) {
          await client.query(
            `UPDATE ork_claim_subtasks
                SET status = 'unknown', error_code = 'INVALID_ENVELOPE', error_message = $2, updated_at = NOW()
              WHERE id = $1::uuid`,
            [row.id, "Не удалось прочитать ID созданной задачи Битрикс24."],
          );
          await insertSubtaskEvent(
            client,
            claimId,
            "b24_subtask_failed",
            "Не удалось создать подзадачу в Битрикс24: неясный ответ.",
            { subtask_id: row.id, idempotency_key: idempotencyKey, status: "unknown" },
          );
        } else {
          await client.query(
            `UPDATE ork_claim_subtasks SET status = 'created', b24_task_id = $2, updated_at = NOW(), error_code = NULL, error_message = NULL
              WHERE id = $1::uuid`,
            [row.id, newId],
          );
          const text = `Подзадача Б24 №${newId} назначена на ${assignee.label}, файлов: ${attachmentIdList.length}.`;
          await insertSubtaskEvent(client, claimId, "b24_subtask_created", text, {
            subtask_id: row.id,
            b24_task_id: newId,
            assignee_b24_user_id: assignee.b24UserId,
            assignee_label: assignee.label,
            attachment_count: attachmentIdList.length,
            idempotency_key: idempotencyKey,
          });
        }
        await client.query("COMMIT");
        finalRow = (await loadSubtaskRow(client, claimId, idempotencyKey)) ?? row;
      } else {
        const status = subtaskStatusFromB24Failure(b24.code);
        const message =
          status === "unknown"
            ? subtaskUnknownOutcomeMessage(b24.code)
            : b24.message || "Ошибка Битрикс24.";
        await client.query(
          `UPDATE ork_claim_subtasks
              SET status = $2, error_code = $3, error_message = $4, updated_at = NOW()
            WHERE id = $1::uuid`,
          [row.id, status, b24.code, message.slice(0, 2000)],
        );
        await insertSubtaskEvent(
          client,
          claimId,
          "b24_subtask_failed",
          `Не удалось создать подзадачу в Битрикс24: ${message.slice(0, 500)}`,
          { subtask_id: row.id, idempotency_key: idempotencyKey, status, error_code: b24.code },
        );
        await client.query("COMMIT");
        finalRow = (await loadSubtaskRow(client, claimId, idempotencyKey)) ?? row;
      }
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    if (finalRow) {
      claimTaskAccess = await ensureAssigneeClaimTaskAccess(client, claimId, b24TaskId, finalRow);
    }
  } finally {
    await client.query(`SELECT pg_advisory_unlock($1::integer, $2::integer)`, [lockA, lockLo]).catch(() => undefined);
    await client.query(`SELECT pg_advisory_unlock($1::integer, $2::integer)`, [semLockA, semLo]).catch(() => undefined);
    client.release();
  }

  if (!finalRow) throw new OrkError(500, "INTERNAL", "Запись подзадачи не найдена.");
  const httpStatus = finalRow.status === "created" ? 201 : finalRow.status === "failed" ? 502 : 200;
  return { status: httpStatus, body: mapSubtaskToApi(finalRow, claimTaskAccess) };
}