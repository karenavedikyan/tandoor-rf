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
      return {
        commentId: messageId,
        authorB24Id: authorId,
        authorName,
        text,
        createdAt,
        isSystem,
        attachments: [],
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