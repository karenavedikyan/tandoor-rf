import type { Response } from "express";
import type { Pool, PoolClient } from "pg";
import type { ClaimB24CommentAttachment } from "./agent-event-types";
import { assertUploadFileAllowed } from "../kb/service";
import { KbValidationError } from "../kb/errors";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { apiError } from "../shared/errors";
import { OrkError } from "./errors";
import { streamB24FileToResponse } from "./b24-events/files";
import { canActOnClaimIntake } from "./claim-intake-access";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import {
  assertClaimHumanMutationAllowed,
  canArchiveDeleteClaims,
  canManageDeletedClaims,
  claimIsArchived,
  claimIsSoftDeleted,
  isValidClaimUuid,
  loadClaimLifecycleState,
} from "./claim-lifecycle";
import { loadOrkActor, type OrkActor } from "./access";
import { canViewClaim } from "./claim-access";
import { actorIsProjectExpert } from "./profile-roles";
import { computeClaimIntake } from "./claim-intake";
import { toMskIso } from "./format";
import { loadClaimIntakeSource } from "./claim-intake-load";
import { loadOrkConfig } from "./config";
import { loadOrkSettings, withTx } from "./service";

type Db = Pool | PoolClient;

export const ORK_B24_ATTACHMENT_SOURCES = ["b24_task", "b24_comment", "b24_task_chat"] as const;

export const ORK_B24_ATTACHMENTS_IN_TASK_LABEL = "вложения в задаче Битрикс24";

export const ORK_B24_FILES_IN_TASK_LINK_LABEL = "Файлы в задаче Битрикс24";

export function isOrkB24AttachmentSource(source: string): boolean {
  return (ORK_B24_ATTACHMENT_SOURCES as readonly string[]).includes(source);
}

export async function claimHasB24FilesInTask(db: Db, claimId: string): Promise<boolean> {
  const r = await db.query<{ ok: boolean }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM ork_claim_attachments
         WHERE claim_id = $1::uuid AND source = ANY($2::text[])
       )
       OR EXISTS (
         SELECT 1 FROM ork_claim_events
         WHERE claim_id = $1::uuid
           AND kind = 'b24_comment'
           AND (
             COALESCE((payload->>'unresolved_attachment_count')::int, 0) > 0
             OR COALESCE((payload->>'attachment_count')::int, 0) > 0
           )
       )
     ) AS ok`,
    [claimId, ORK_B24_ATTACHMENT_SOURCES],
  );
  return Boolean(r.rows[0]?.ok);
}

export async function claimHasB24UnresolvedMediaSignal(db: Db, claimId: string): Promise<boolean> {
  const r = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM ork_claim_events
       WHERE claim_id = $1::uuid
         AND COALESCE((payload->>'unresolved_attachment_count')::int, 0) > 0
     ) AS ok`,
    [claimId],
  );
  return Boolean(r.rows[0]?.ok);
}

export function agentWebhookAttachmentsForB24Comment(
  attachments: ClaimB24CommentAttachment[],
  unresolvedCount: number,
): ClaimB24CommentAttachment[] {
  if (attachments.length === 0 && unresolvedCount <= 0) return [];
  return [
    {
      file_id: "0",
      name: ORK_B24_ATTACHMENTS_IN_TASK_LABEL,
      size: 0,
      mime: "application/octet-stream",
      kind: "other",
    },
  ];
}

export async function listClaimAttachmentsVisibleInLk(db: Db, claimId: string) {
  const all = await listClaimAttachments(db, claimId);
  return all.filter((a) => a.source === "lk");
}

export const ORK_CLAIM_MAX_ATTACHMENTS = 50;
export const ORK_CLAIM_MAX_FILE_BYTES = 20 * 1024 * 1024;

export function attachmentKindForMime(mime: string): "image" | "video" | "doc" | "other" {
  const m = mime.toLowerCase().split(";")[0]!.trim();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m === "application/pdf" || m.includes("word") || m.includes("sheet") || m === "text/plain") return "doc";
  return "other";
}

function b24KindToDb(kind: ClaimB24CommentAttachment["kind"]): "image" | "video" | "doc" | "other" {
  if (kind === "image") return "image";
  if ((kind as string) === "video") return "video";
  if (kind === "document") return "doc";
  return "other";
}

export async function insertB24ClaimAttachments(
  db: Db,
  claimId: string,
  source: "b24_task" | "b24_comment" | "b24_task_chat",
  attachments: ClaimB24CommentAttachment[],
): Promise<void> {
  for (const a of attachments) {
    const fileId = Number(a.file_id);
    const b24Id = Number.isSafeInteger(fileId) && fileId > 0 ? fileId : null;
    const byteSize = Math.min(Math.max(0, Number(a.size) || 0), 2147483647);
    await db.query(
      `INSERT INTO ork_claim_attachments (claim_id, source, b24_file_id, name, mime_type, byte_size, kind)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7)
       ON CONFLICT DO NOTHING`,
      [
        claimId,
        source,
        b24Id,
        a.name.slice(0, 255),
        a.mime.slice(0, 128),
        byteSize,
        b24KindToDb(a.kind),
      ],
    );
  }
}

export async function backfillTaskAttachmentsIfNeeded(db: Db, claimId: string, taskId: number): Promise<void> {
  const have = await db.query(`SELECT 1 FROM ork_claim_attachments WHERE claim_id = $1::uuid AND source = 'b24_task' LIMIT 1`, [
    claimId,
  ]);
  if (have.rows[0]) return;
  const { fetchB24Task } = await import("./b24-events/task-fetch");
  const { orkB24CallWithRetries } = await import("./b24-events/b24-read");
  const res = await orkB24CallWithRetries("tasks.task.get", {
    taskId,
    select: ["ID", "UF_TASK_WEBDAV_FILES"],
  });
  if (!res.ok) return;
  const task = (res.result as { task?: Record<string, unknown> })?.task ?? res.result;
  if (!task || typeof task !== "object") return;
  const { fetchB24TaskAttachments } = await import("./b24-events/task-attachments");
  const attachments = await fetchB24TaskAttachments(db, task as Record<string, unknown>);
  if (attachments.length) await insertB24ClaimAttachments(db, claimId, "b24_task", attachments);
  void fetchB24Task;
}

export async function listClaimAttachments(db: Db, claimId: string) {
  const r = await db.query<{
    id: string;
    source: string;
    name: string;
    mime_type: string;
    byte_size: number;
    kind: string;
    b24_file_id: string | null;
    uploaded_by_name: string;
    created_at: Date;
  }>(
    `SELECT id::text, source, name, mime_type, byte_size, kind, b24_file_id::text, uploaded_by_name, created_at
       FROM ork_claim_attachments WHERE claim_id = $1::uuid ORDER BY created_at, id`,
    [claimId],
  );
  return r.rows;
}

export async function streamClaimAttachment(
  pool: Pool,
  claimId: string,
  attId: string,
  res: Response,
): Promise<void> {
  const r = await pool.query<{
    source: string;
    b24_file_id: string | null;
    mime_type: string;
    name: string;
    content: Buffer | null;
    kind: string;
  }>(
    `SELECT source, b24_file_id::text, mime_type, name, content, kind FROM ork_claim_attachments
      WHERE claim_id = $1::uuid AND id = $2::uuid`,
    [claimId, attId],
  );
  const row = r.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Файл не найден.");
  if (isOrkB24AttachmentSource(row.source)) {
    throw new OrkError(404, "NOT_FOUND", "Файл не найден.");
  }
  if (row.source === "lk") {
    if (!row.content) throw new OrkError(404, "NOT_FOUND", "Файл не найден.");
    res.setHeader("Content-Type", row.mime_type);
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`);
    res.status(200).send(row.content);
    return;
  }
  if (row.kind === "video") {
    throw new OrkError(415, "WATCH_IN_B24", "Видео из Битрикс24 смотрите в задаче.");
  }
  const fileId = row.b24_file_id;
  if (!fileId) throw new OrkError(404, "NOT_FOUND", "Файл не найден.");
  const streamed = await streamB24FileToResponse(res, fileId);
  if (streamed.status !== 200) {
    throw new OrkError(streamed.status, streamed.code ?? "B24_UNAVAILABLE", "Не удалось открыть файл.");
  }
}

export async function uploadClaimAttachmentLk(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  file: { name: string; mime: string; content: Buffer },
): Promise<{ id: string; intake: ReturnType<typeof computeClaimIntake>; message: string }> {
  try {
    assertUploadFileAllowed(file.name, file.mime, file.content.length);
  } catch (e) {
    if (e instanceof KbValidationError) throw new OrkError(422, "VALIDATION_ERROR", e.message);
    throw e;
  }
  if (file.content.length > ORK_CLAIM_MAX_FILE_BYTES) {
    throw new OrkError(422, "VALIDATION_ERROR", "Файл слишком большой.");
  }

  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await db.query<{
      b24_task_id: string;
      claim_no: string;
      test_mode: boolean;
      manual_by: string | null;
      closed_at: Date | null;
      archived_at: Date | null;
      deleted_at: Date | null;
      responsible_user_id: string | null;
    }>(
      `SELECT b24_task_id::text, claim_no, test_mode, manual_by::text, closed_at, archived_at, deleted_at,
              responsible_user_id::text FROM ork_claims WHERE id = $1::uuid FOR UPDATE`,
      [claimId],
    );
    const row = claim.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (row.closed_at || row.archived_at) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    if (!canActOnClaimIntake(actor, row)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    const cnt = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_attachments WHERE claim_id = $1::uuid`,
      [claimId],
    );
    if (Number(cnt.rows[0]?.n ?? 0) >= ORK_CLAIM_MAX_ATTACHMENTS) {
      throw new OrkError(422, "VALIDATION_ERROR", "Слишком много файлов.");
    }
    const kind = attachmentKindForMime(file.mime);
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claim_attachments (claim_id, source, name, mime_type, byte_size, kind, content, uploaded_by_user_id, uploaded_by_name)
       VALUES ($1::uuid, 'lk', $2, $3, $4, $5, $6, $7::uuid, $8) RETURNING id::text`,
      [claimId, file.name.slice(0, 255), file.mime.slice(0, 128), file.content.length, kind, file.content, actor.userId, actor.fullName],
    );
    const id = ins.rows[0]!.id;
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label)
       VALUES ($1::uuid, 'claim_intake_human', $2, $3::uuid, $4)`,
      [claimId, `Данные рекламации: приложен файл ${file.name.slice(0, 120)}`, actor.userId, actor.fullName],
    );
    const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
    const settings = await loadOrkSettings(db);
    let outboxId: number | null = null;
    if (!row.manual_by && settings.executor === "agents") {
      outboxId = await enqueueAgentEvent(db, buildDeliveryId("att", id, "upload"), "claim.updated_by_human", {
        event: "claim.updated_by_human",
        claim_b24_task_id: Number(row.b24_task_id),
        claim_no: row.claim_no,
        claim_id: claimId,
        test_mode: row.test_mode,
        author: { name: actor.fullName, user_id: actor.userId },
        changes: [],
        comment: null,
        updated_at: toMskIso(new Date()),
        intake_changes: [{ key: "photo", action: "file_added", attachment_id: id, name: file.name }],
        intake,
      });
    }
    return { id, intake, outboxId };
  });
  if (result.outboxId) deliverSoon(pool, result.outboxId);
  return {
    id: result.id,
    intake: result.intake,
    message: `Данные рекламации: приложен файл ${file.name.slice(0, 120)}`,
  };
}

async function assertClaimAttachmentRouteView(
  pool: Pool,
  actor: OrkActor,
  claimId: string,
): Promise<void> {
  const r = await pool.query<{ id: string; lk_client_guid: string | null; manager_b24_id: string | null }>(
    `SELECT id::text, lk_client_guid::text, manager_b24_id::text FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const row = r.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  if (!(await canViewClaim(pool, actor, row))) {
    if (actor.isOrkParticipant) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    throw new OrkError(403, "FORBIDDEN", "Претензия недоступна для вашей роли.");
  }
  const lifecycle = await loadClaimLifecycleState(pool, claimId);
  if (lifecycle && claimIsSoftDeleted(lifecycle) && !canManageDeletedClaims(actor)) {
    throw new OrkError(404, "claim_deleted", "Рекламация удалена.");
  }
  if (lifecycle && claimIsArchived(lifecycle) && actorIsProjectExpert(actor.orkRoles) && !canArchiveDeleteClaims(actor)) {
    throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  }
}

export async function orkClaimAttachmentUploadHandler(req: import("express").Request, res: Response): Promise<void> {
  if (!loadOrkConfig().enabled) {
    setNoStore(res);
    res.status(404).json(apiError("NOT_FOUND", "Не найдено."));
    return;
  }
  const pool = getPool();
  if (!pool) {
    setNoStore(res);
    res.status(503).json(apiError("SERVICE_UNAVAILABLE", "Сервис недоступен."));
    return;
  }
  const userId = (req as import("../access/middleware").AccessRequest).authUser?.id;
  if (!userId) {
    setNoStore(res);
    res.status(401).json(apiError("UNAUTHORIZED", "Требуется вход."));
    return;
  }
  const claimId = String(req.params.id ?? "").trim();
  if (!isValidClaimUuid(claimId)) {
    setNoStore(res);
    res.status(422).json(apiError("VALIDATION_ERROR", "id: UUID рекламации."));
    return;
  }
  try {
    const actor = await loadOrkActor(pool, userId);
    if (!actor) throw new OrkError(403, "FORBIDDEN", "Раздел недоступен.");
    await assertClaimAttachmentRouteView(pool, actor, claimId);
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
    if (!buf.length) throw new OrkError(422, "VALIDATION_ERROR", "Пустой файл.");
    const rawName = req.header("x-filename") ?? req.header("x-file-name");
    if (!rawName || !String(rawName).trim()) {
      throw new OrkError(400, "VALIDATION_ERROR", "Заголовок X-Filename обязателен.");
    }
    let name: string;
    try {
      name = decodeURIComponent(String(rawName)).trim().slice(0, 255);
    } catch {
      throw new OrkError(400, "VALIDATION_ERROR", "Некорректное имя файла в X-Filename.");
    }
    if (!name) throw new OrkError(400, "VALIDATION_ERROR", "Пустое имя файла.");
    const mime = String(req.header("content-type") ?? "application/octet-stream").slice(0, 128);
    const result = await uploadClaimAttachmentLk(pool, claimId, actor, { name, mime, content: buf });
    setNoStore(res);
    res.status(200).json(result);
  } catch (error) {
    setNoStore(res);
    if (error instanceof KbValidationError) {
      res.status(422).json(apiError("VALIDATION_ERROR", error.message));
      return;
    }
    if (error instanceof OrkError) {
      res.status(error.status).json(apiError(error.code, error.message));
      return;
    }
    res.status(500).json(apiError("SERVICE_UNAVAILABLE", "Не удалось загрузить файл."));
  }
}