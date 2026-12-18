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
  unresolvedAttachmentCount: number;
  unresolvedAttachmentCode: string | null;
};

export type B24CommentLookup = {
  taskId: number;
  commentId: number;
  commentItemId: number | null;
  messageId: number | null;
  viaTaskChat: boolean;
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

function mapDiskFileRecord(f: Record<string, unknown>, resolvedFileId: string): ClaimB24CommentAttachment {
  const name = String(readField(f, ["NAME", "name"]) ?? "file").slice(0, 255);
  const sizeRaw = readField(f, ["SIZE", "size"]);
  const size = Number(sizeRaw ?? 0);
  const mime = String(readField(f, ["CONTENT_TYPE", "contentType", "TYPE", "type"]) ?? "application/octet-stream").slice(
    0,
    128,
  );
  return {
    file_id: resolvedFileId,
    name,
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    mime,
    kind: mimeKind(mime),
  };
}

async function diskFileMeta(objectId: string): Promise<ClaimB24CommentAttachment | null> {
  const file = await orkB24CallWithRetries("disk.file.get", { id: objectId });
  if (!file.ok || !file.result || typeof file.result !== "object") return null;
  const resolvedFileId = String(readField(file.result as Record<string, unknown>, ["ID", "id"]) ?? objectId);
  return mapDiskFileRecord(file.result as Record<string, unknown>, resolvedFileId);
}

async function attachmentMeta(fileId: string): Promise<ClaimB24CommentAttachment | null> {
  const attached = await orkB24CallWithRetries("disk.attachedObject.get", { id: fileId });
  if (!attached.ok) return null;
  const a = attached.result as Record<string, unknown> | null;
  const objectId = a?.OBJECT_ID ?? a?.objectId;
  if (objectId === null || objectId === undefined) return null;
  return diskFileMeta(String(objectId));
}

function imFileMimeType(rec: Record<string, unknown>): string {
  const raw = String(
    readField(rec, ["type", "TYPE", "mimeType", "MIME_TYPE", "contentType", "CONTENT_TYPE"]) ?? "",
  ).trim();
  if (!raw) return "application/octet-stream";
  if (raw.includes("/")) return raw.slice(0, 128);
  const t = raw.toLowerCase();
  if (t === "image" || t === "photo") return "image/jpeg";
  if (t === "video") return "video/mp4";
  return "application/octet-stream";
}

function attachmentFromImFile(rec: Record<string, unknown>, fallbackId: string): ClaimB24CommentAttachment | null {
  const fileId = String(readField(rec, ["id", "ID"]) ?? fallbackId).trim();
  if (!fileId) return null;
  const name = String(readField(rec, ["name", "NAME", "fileName", "FILENAME"]) ?? "file").slice(0, 255);
  const sizeRaw = readField(rec, ["size", "SIZE"]);
  const size = Number(sizeRaw ?? 0);
  const mime = imFileMimeType(rec);
  return {
    file_id: fileId,
    name,
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    mime,
    kind: mimeKind(mime),
  };
}

function normalizeImFilesMap(envelope: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  const raw = readField(envelope, ["files", "FILES"]);
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = readField(rec, ["id", "ID"]);
      if (id !== null && id !== undefined && String(id).trim()) map.set(String(id).trim(), rec);
    }
    return map;
  }
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      map.set(String(key).trim(), value as Record<string, unknown>);
    }
  }
  return map;
}

function collectChatMessageFileIds(msg: Record<string, unknown>): string[] {
  const params = readField(msg, ["params", "PARAMS"]);
  if (!params || typeof params !== "object") return [];
  const raw = readField(params as Record<string, unknown>, ["FILE_ID", "fileId", "file_id", "FILEID"]);
  const ids: string[] = [];
  const push = (value: unknown) => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    const s = String(value).trim();
    if (s) ids.push(s);
  };
  push(raw);
  return [...new Set(ids)];
}

async function resolveChatMessageAttachments(
  filesMap: Map<string, Record<string, unknown>>,
  fileIds: string[],
): Promise<{
  attachments: ClaimB24CommentAttachment[];
  unresolvedCount: number;
  unresolvedCode: string | null;
}> {
  const attachments: ClaimB24CommentAttachment[] = [];
  let unresolvedCount = 0;
  let unresolvedCode: string | null = null;

  for (const fid of fileIds) {
    const fromEnvelope = filesMap.get(fid) ?? filesMap.get(String(Number(fid)));
    let meta = fromEnvelope ? attachmentFromImFile(fromEnvelope, fid) : null;
    const needsDisk =
      !meta ||
      !String(meta.name).trim() ||
      meta.name === "file" ||
      meta.size <= 0 ||
      meta.mime === "application/octet-stream";
    if (needsDisk) {
      const diskMeta = await diskFileMeta(fid);
      if (diskMeta) meta = diskMeta;
    }
    if (!meta) {
      unresolvedCount += 1;
      unresolvedCode = unresolvedCode ?? (fromEnvelope ? "incomplete_metadata" : "file_not_in_envelope");
      continue;
    }
    attachments.push(meta);
  }

  return { attachments, unresolvedCount, unresolvedCode };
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

function mapCommentItemRecord(record: Record<string, unknown>, commentId: number): FetchedB24Comment {
  const authorB24Id = parseIntId(readField(record, ["AUTHOR_ID", "authorId"]));
  const authorName = String(readField(record, ["AUTHOR_NAME", "authorName"]) ?? "").trim();
  const postMessage = String(readField(record, ["POST_MESSAGE", "postMessage"]) ?? "");
  const messageType = String(readField(record, ["MESSAGE_TYPE", "messageType"]) ?? "").toUpperCase();
  const isSystem = messageType === "S" || authorB24Id === 0;
  const createdAt = typeof readField(record, ["POST_DATE", "postDate"]) === "string"
    ? (readField(record, ["POST_DATE", "postDate"]) as string)
    : null;
  return {
    commentId,
    authorB24Id: authorB24Id === 0 ? null : authorB24Id,
    authorName,
    text: postMessage.trim().slice(0, 4000),
    createdAt,
    isSystem,
    attachments: [],
    unresolvedAttachmentCount: 0,
    unresolvedAttachmentCode: null,
  };
}

function userNameFromImUsers(users: unknown, authorId: number): string {
  if (!Array.isArray(users)) return "";
  for (const row of users) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;
    const id = parseIntId(readField(rec, ["id", "ID"]));
    if (id !== authorId) continue;
    const name = String(readField(rec, ["name", "NAME"]) ?? "").trim();
    if (name) return name;
    const first = String(readField(rec, ["first_name", "FIRST_NAME"]) ?? "").trim();
    const last = String(readField(rec, ["last_name", "LAST_NAME"]) ?? "").trim();
    return `${first} ${last}`.trim();
  }
  return "";
}

async function fetchCommentFromItemApi(
  db: Db,
  taskId: number,
  commentItemId: number,
  claimId: string,
): Promise<FetchedB24Comment | null> {
  const byGet = await orkB24CallWithRetries("task.commentitem.get", {
    TASKID: taskId,
    ITEMID: commentItemId,
  });
  if (byGet.ok) {
    const record = byGet.result && typeof byGet.result === "object" ? (byGet.result as Record<string, unknown>) : null;
    if (record) {
      const mapped = mapCommentItemRecord(record, commentItemId);
      const attachmentIds = collectAttachmentIds(record);
      for (const aid of attachmentIds) {
        const meta = await attachmentMeta(aid);
        if (meta) mapped.attachments.push(meta);
      }
      return mapped;
    }
  } else if (!byGet.retryable) {
    await notifyB24ReadFailure(db, { action: "task.commentitem.get", taskId, claimId }, byGet.code);
  }

  const res = await orkB24CallWithRetries("task.commentitem.getlist", {
    TASKID: taskId,
    FILTER: { ID: commentItemId },
  });
  if (!res.ok) {
    await notifyB24ReadFailure(db, { action: "task.commentitem.getlist", taskId, claimId }, res.code);
    return null;
  }
  const rows = normalizeCommentList(res.result);
  const record = rows.find((r) => parseIntId(readField(r, ["ID", "id"])) === commentItemId) ?? rows[0];
  if (!record) {
    await notifyB24ReadFailure(db, { action: "task.commentitem.getlist", taskId, claimId }, "INVALID_ENVELOPE");
    return null;
  }
  const mapped = mapCommentItemRecord(record, commentItemId);
  const attachmentIds = collectAttachmentIds(record);
  for (const aid of attachmentIds) {
    const meta = await attachmentMeta(aid);
    if (meta) mapped.attachments.push(meta);
  }
  return mapped;
}

async function fetchTaskChatId(taskId: number): Promise<number | null> {
  const taskRes = await orkB24CallWithRetries("tasks.task.get", {
    taskId,
    select: ["ID", "CHAT_ID", "chatId"],
  });
  if (!taskRes.ok) return null;
  const top = taskRes.result && typeof taskRes.result === "object" ? (taskRes.result as Record<string, unknown>) : null;
  const task = top?.task ?? top?.TASK ?? top;
  if (!task || typeof task !== "object") return null;
  return parseIntId(readField(task as Record<string, unknown>, ["chatId", "CHAT_ID", "CHATID"]));
}

async function fetchChatMessage(
  db: Db,
  lookup: B24CommentLookup,
  claimId: string,
  chatId: number,
): Promise<FetchedB24Comment | null> {
  const messageId = lookup.messageId ?? lookup.commentId;
  let lastId: number | undefined;
  for (let page = 0; page < 6; page += 1) {
    const body: Record<string, unknown> = {
      CHAT_ID: chatId,
      LIMIT: 50,
    };
    if (lastId !== undefined) body.LAST_ID = lastId;

    const res = await orkB24CallWithRetries("im.dialog.messages.get", body);
    if (!res.ok) {
      await notifyB24ReadFailure(db, { action: "im.dialog.messages.get", taskId: lookup.taskId, claimId }, res.code);
      return null;
    }
    const envelope = res.result && typeof res.result === "object" ? (res.result as Record<string, unknown>) : null;
    const messages = Array.isArray(envelope?.messages) ? envelope!.messages : [];
    const users = envelope?.users;
    const filesMap = envelope ? normalizeImFilesMap(envelope) : new Map<string, Record<string, unknown>>();
    if (messages.length === 0) break;

    let minId: number | null = null;
    for (const row of messages) {
      if (!row || typeof row !== "object") continue;
      const msg = row as Record<string, unknown>;
      const id = parseIntId(readField(msg, ["id", "ID"]));
      if (id && (minId === null || id < minId)) minId = id;
      if (id !== messageId) continue;
      const authorId = parseIntId(readField(msg, ["author_id", "authorId", "AUTHOR_ID"]));
      const text = String(readField(msg, ["text", "TEXT"]) ?? "").trim().slice(0, 4000);
      const dateRaw = readField(msg, ["date", "DATE"]);
      const createdAt = typeof dateRaw === "string" ? dateRaw : null;
      const isSystem = authorId === 0 || authorId === null;
      const authorName = authorId ? userNameFromImUsers(users, authorId) : "";
      const chatFileIds = collectChatMessageFileIds(msg);
      const resolved = await resolveChatMessageAttachments(filesMap, chatFileIds);
      return {
        commentId: messageId,
        authorB24Id: authorId,
        authorName,
        text,
        createdAt,
        isSystem,
        attachments: resolved.attachments,
        unresolvedAttachmentCount: resolved.unresolvedCount,
        unresolvedAttachmentCode: resolved.unresolvedCode,
      };
    }

    if (minId === null) break;
    lastId = minId;
  }

  await notifyB24ReadFailure(db, { action: "im.dialog.messages.get", taskId: lookup.taskId, claimId }, "INVALID_ENVELOPE");
  return null;
}

export async function fetchB24TaskComment(
  db: Db,
  lookup: B24CommentLookup,
  claimId: string,
): Promise<{ comment: FetchedB24Comment | null; failureCode: string | null }> {
  const { taskId, commentItemId, viaTaskChat, messageId } = lookup;

  if (!viaTaskChat && commentItemId) {
    const classic = await fetchCommentFromItemApi(db, taskId, commentItemId, claimId);
    if (classic) return { comment: classic, failureCode: null };
  }

  const chatMessageId = messageId ?? (viaTaskChat ? lookup.commentId : null);
  if (chatMessageId) {
    const chatId = await fetchTaskChatId(taskId);
    if (!chatId) {
      await notifyB24ReadFailure(db, { action: "tasks.task.get", taskId, claimId }, "INVALID_ENVELOPE");
      return { comment: null, failureCode: "chat_id_missing" };
    }
    const fromChat = await fetchChatMessage(db, lookup, claimId, chatId);
    if (fromChat) return { comment: fromChat, failureCode: null };
    return { comment: null, failureCode: "chat_message_missing" };
  }

  if (commentItemId) {
    return { comment: null, failureCode: "comment_item_missing" };
  }
  return { comment: null, failureCode: "no_comment_ref" };
}

export async function listClaimStoredB24AttachmentFileIds(pool: Pool | PoolClient, claimId: string): Promise<Set<string>> {
  const res = await pool.query<{ payload: { attachment_file_ids?: unknown } | null }>(
    `SELECT payload FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'b24_comment'`,
    [claimId],
  );
  const fileIds = new Set<string>();
  for (const row of res.rows) {
    const raw = row.payload?.attachment_file_ids;
    if (!Array.isArray(raw)) continue;
    for (const id of raw) {
      const s = String(id ?? "").trim();
      if (s) fileIds.add(s);
    }
  }
  return fileIds;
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