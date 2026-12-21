import type { Pool, PoolClient } from "pg";
import type { ClaimB24CommentAttachment } from "../agent-event-types";
import { orkB24CallWithRetries } from "./b24-read";

type Db = Pool | PoolClient;

function readField(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (key in record) return record[key];
    const lower = key.toLowerCase();
    if (lower in record) return record[lower];
  }
  return undefined;
}

function mimeKind(mime: string): ClaimB24CommentAttachment["kind"] {
  const m = mime.toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video" as ClaimB24CommentAttachment["kind"];
  if (
    m === "application/pdf" ||
    m.includes("wordprocessingml") ||
    m.includes("spreadsheetml") ||
    m === "text/plain"
  ) {
    return "document";
  }
  return "other";
}

async function diskFileMeta(objectId: string): Promise<ClaimB24CommentAttachment | null> {
  const file = await orkB24CallWithRetries("disk.file.get", { id: objectId });
  if (!file.ok || !file.result || typeof file.result !== "object") return null;
  const f = file.result as Record<string, unknown>;
  const name = String(readField(f, ["NAME", "name"]) ?? "file").slice(0, 255);
  const sizeRaw = readField(f, ["SIZE", "size"]);
  const size = Number(sizeRaw ?? 0);
  const mime = String(readField(f, ["CONTENT_TYPE", "contentType"]) ?? "application/octet-stream").slice(0, 128);
  return {
    file_id: String(readField(f, ["ID", "id"]) ?? objectId),
    name,
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    mime,
    kind: mimeKind(mime),
  };
}

async function attachmentMeta(attachedId: string): Promise<ClaimB24CommentAttachment | null> {
  const attached = await orkB24CallWithRetries("disk.attachedObject.get", { id: attachedId });
  if (!attached.ok) return null;
  const a = attached.result as Record<string, unknown> | null;
  const objectId = a?.OBJECT_ID ?? a?.objectId;
  if (objectId === null || objectId === undefined) return null;
  const meta = await diskFileMeta(String(objectId));
  if (!meta) return null;
  return { ...meta, file_id: String(readField(a as Record<string, unknown>, ["ID", "id"]) ?? attachedId) };
}

export async function fetchB24TaskAttachments(
  db: Db,
  taskRecord: Record<string, unknown>,
): Promise<ClaimB24CommentAttachment[]> {
  const filesRaw = readField(taskRecord, ["ufTaskWebdavFiles", "UF_TASK_WEBDAV_FILES"]);
  const ids: string[] = [];
  if (Array.isArray(filesRaw)) {
    for (const item of filesRaw) {
      if (item === null || item === undefined) continue;
      ids.push(String(item).trim());
    }
  } else if (filesRaw && typeof filesRaw === "object") {
    for (const v of Object.values(filesRaw as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      ids.push(String(v).trim());
    }
  }
  const out: ClaimB24CommentAttachment[] = [];
  for (const id of ids) {
    if (!id) continue;
    const meta = await attachmentMeta(id);
    if (meta) out.push(meta);
  }
  return out;
}

export async function fetchB24TaskExtraFields(
  db: Db,
  taskId: number,
  taskRecord: Record<string, unknown>,
): Promise<{
  description: string;
  createdById: number | null;
  createdByName: string;
  crm: unknown;
  attachments: ClaimB24CommentAttachment[];
}> {
  const descRaw = readField(taskRecord, ["description", "DESCRIPTION"]);
  const description = typeof descRaw === "string" ? descRaw : String(descRaw ?? "");
  const createdRaw = readField(taskRecord, ["createdBy", "CREATED_BY"]);
  let createdById: number | null = null;
  if (createdRaw !== null && createdRaw !== undefined && String(createdRaw).trim()) {
    const n = Number(String(createdRaw).trim());
    if (Number.isSafeInteger(n) && n > 0) createdById = n;
  }
  let createdByName = "";
  if (createdById) {
    const u = await orkB24CallWithRetries("user.get", { ID: createdById });
    if (u.ok && Array.isArray(u.result) && u.result[0]) {
      const rec = u.result[0] as Record<string, unknown>;
      createdByName = [rec.NAME, rec.LAST_NAME].filter(Boolean).map(String).join(" ").trim();
    }
  }
  const crm = readField(taskRecord, ["ufCrmTask", "UF_CRM_TASK"]) ?? null;
  const attachments = await fetchB24TaskAttachments(db, taskRecord);
  return { description, createdById, createdByName, crm, attachments };
}