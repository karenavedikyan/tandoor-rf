import { orkB24CallWithRetries, notifyB24ReadFailure } from "./b24-read";
import type { ClaimB24CommentAttachment } from "../agent-event-types";
import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export type FetchedB24Comment = {
  commentId: number;
  authorB24Id: number | null;
  authorName: string;
  text: string;
  createdAt: string | null;
  isSystem: boolean;
  attachments: ClaimB24CommentAttachment[];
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

function parseIntId(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(String(raw).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function mimeKind(mime: string): ClaimB24CommentAttachment["kind"] {
  const m = mime.toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (
    m === "application/pdf" ||
    m.includes("wordprocessingml") ||
    m.includes("spreadsheetml") ||
    m === "text/plain" ||
    m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    m === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return "document";
  }
  return "other";
}

async function attachmentMeta(fileId: string): Promise<ClaimB24CommentAttachment | null> {
  const attached = await orkB24CallWithRetries("disk.attachedObject.get", { id: fileId });
  if (!attached.ok) return null;
  const a = attached.result as Record<string, unknown> | null;
  const objectId = a?.OBJECT_ID ?? a?.objectId;
  if (objectId === null || objectId === undefined) return null;
  const file = await orkB24CallWithRetries("disk.file.get", { id: objectId });
  if (!file.ok) return null;
  const f = file.result as Record<string, unknown>;
  const name = String(readField(f, ["NAME", "name"]) ?? "file").slice(0, 255);
  const sizeRaw = readField(f, ["SIZE", "size"]);
  const size = Number(sizeRaw ?? 0);
  const mime = String(readField(f, ["CONTENT_TYPE", "contentType", "TYPE", "type"]) ?? "application/octet-stream").slice(0, 128);
  const resolvedFileId = String(readField(f, ["ID", "id"]) ?? objectId);
  return {
    file_id: resolvedFileId,
    name,
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    mime,
    kind: mimeKind(mime),
  };
}

function collectAttachmentIds(record: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const uf = readField(record, ["UF_FORUM_MESSAGE_DOC", "ufForumMessageDoc"]);
  if (Array.isArray(uf)) {
    for (const item of uf) {
      if (item !== null && item !== undefined && String(item).trim()) ids.push(String(item).trim());
    }
  }
  const attached = readField(record, ["ATTACHED_OBJECTS", "attachedObjects"]);
  if (attached && typeof attached === "object") {
    for (const value of Object.values(attached as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const v = value as Record<string, unknown>;
      const id = v.ATTACHMENT_ID ?? v.attachmentId ?? v.FILE_ID ?? v.fileId ?? v.ID ?? v.id;
      if (id !== null && id !== undefined && String(id).trim()) ids.push(String(id).trim());
    }
  }
  return [...new Set(ids)];
}

function normalizeCommentList(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result.filter((r) => r && typeof r === "object") as Record<string, unknown>[];
  if (result && typeof result === "object") {
    const obj = result as Record<string, unknown>;
    const list = obj.comments ?? obj.COMMENTS ?? obj.items;
    if (Array.isArray(list)) return list.filter((r) => r && typeof r === "object") as Record<string, unknown>[];
  }
  return [];
}

export async function fetchB24TaskComment(
  db: Db,
  taskId: number,
  commentId: number,
  claimId: string,
): Promise<FetchedB24Comment | null> {
  const res = await orkB24CallWithRetries("task.commentitem.getlist", {
    TASKID: taskId,
    FILTER: { ID: commentId },
  });
  if (!res.ok) {
    await notifyB24ReadFailure(db, { action: "task.commentitem.getlist", taskId, claimId }, res.code);
    return null;
  }
  const rows = normalizeCommentList(res.result);
  const record = rows.find((r) => parseIntId(readField(r, ["ID", "id"])) === commentId) ?? rows[0];
  if (!record) {
    await notifyB24ReadFailure(db, { action: "task.commentitem.getlist", taskId, claimId }, "INVALID_ENVELOPE");
    return null;
  }
  const authorB24Id = parseIntId(readField(record, ["AUTHOR_ID", "authorId"]));
  const authorName = String(readField(record, ["AUTHOR_NAME", "authorName"]) ?? "").trim();
  const postMessage = String(readField(record, ["POST_MESSAGE", "postMessage"]) ?? "");
  const messageType = String(readField(record, ["MESSAGE_TYPE", "messageType"]) ?? "").toUpperCase();
  const isSystem = messageType === "S" || authorB24Id === 0;
  const createdAt = typeof readField(record, ["POST_DATE", "postDate"]) === "string"
    ? (readField(record, ["POST_DATE", "postDate"]) as string)
    : null;
  const text = postMessage.trim().slice(0, 4000);
  const attachmentIds = collectAttachmentIds(record);
  const attachments: ClaimB24CommentAttachment[] = [];
  for (const aid of attachmentIds) {
    const meta = await attachmentMeta(aid);
    if (meta) attachments.push(meta);
  }
  return {
    commentId,
    authorB24Id: authorB24Id === 0 ? null : authorB24Id,
    authorName,
    text,
    createdAt,
    isSystem,
    attachments,
  };
}

export async function listTaskCommentAttachmentFileIds(taskId: number, claimId: string, db: Db): Promise<Set<string>> {
  const res = await orkB24CallWithRetries("task.commentitem.getlist", { TASKID: taskId });
  if (!res.ok) {
    await notifyB24ReadFailure(db, { action: "task.commentitem.getlist", taskId, claimId }, res.code);
    return new Set();
  }
  const fileIds = new Set<string>();
  for (const record of normalizeCommentList(res.result)) {
    for (const aid of collectAttachmentIds(record)) {
      const meta = await attachmentMeta(aid);
      if (meta) fileIds.add(meta.file_id);
    }
  }
  return fileIds;
}