export type B24InboundEventKind = "ONTASKADD" | "ONTASKUPDATE" | "ONTASKCOMMENTADD";

export type B24WebhookRejectReason =
  | "unknown_event"
  | "no_task_id"
  | "no_comment_id";

export type ParsedB24Webhook = {
  kind: B24InboundEventKind;
  taskId: number;
  /** Comment item id (FIELDS_AFTER.ID) when positive; for chat-sourced events may be absent — use commentId instead. */
  commentItemId: number | null;
  /** Chat message id (FIELDS_AFTER.MESSAGE_ID) for the new task card. */
  messageId: number | null;
  /** Identifier used for dedup, agent payloads and timeline (comment item id or chat message id). */
  commentId: number | null;
  /** True when the inbound identifiers came from MESSAGE_ID (new task card with chat). */
  viaTaskChat: boolean;
};

function readNested(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function mergeFieldRecords(...sources: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const src of sources) {
    Object.assign(out, asRecord(src));
  }
  return out;
}

export function parsePositiveInt(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

function fieldsAfterRecord(body: Record<string, unknown>): Record<string, unknown> {
  const data = asRecord(body.data);
  const after =
    data.FIELDS_AFTER ??
    data.fields_after ??
    data.Fields_After ??
    readNested(body, ["data", "FIELDS_AFTER"]) ??
    readNested(body, ["data", "fields_after"]);
  return asRecord(after);
}

function parametersRecord(body: Record<string, unknown>): Record<string, unknown> {
  const data = asRecord(body.data);
  return mergeFieldRecords(data.PARAMETERS, data.parameters, data.Parameters);
}

function readTaskIdFromBody(
  body: Record<string, unknown>,
  fields: Record<string, unknown>,
  opts?: { allowIdAsTask?: boolean },
): number | null {
  const explicit =
    parsePositiveInt(fields.TASK_ID) ??
    parsePositiveInt(fields.task_id) ??
    parsePositiveInt(fields.Task_Id) ??
    parsePositiveInt(readNested(body, ["data", "TASK_ID"])) ??
    parsePositiveInt(readNested(body, ["data", "task_id"]));
  if (explicit) return explicit;
  if (!opts?.allowIdAsTask) return null;
  return parsePositiveInt(fields.ID) ?? parsePositiveInt(fields.id) ?? parsePositiveInt(readNested(body, ["data", "ID"]));
}

function normalizedEvent(body: Record<string, unknown>): string {
  return typeof body.event === "string" ? body.event.trim().toUpperCase() : "";
}

export function b24WebhookRejectReason(body: Record<string, unknown>): B24WebhookRejectReason | null {
  const eventRaw = normalizedEvent(body);
  if (eventRaw !== "ONTASKADD" && eventRaw !== "ONTASKUPDATE" && eventRaw !== "ONTASKCOMMENTADD") {
    return "unknown_event";
  }

  const fields = mergeFieldRecords(fieldsAfterRecord(body), parametersRecord(body));

  if (eventRaw === "ONTASKADD" || eventRaw === "ONTASKUPDATE") {
    const taskId = readTaskIdFromBody(body, fields, { allowIdAsTask: true });
    return taskId ? null : "no_task_id";
  }

  const commentItemId = parsePositiveInt(fields.ID) ?? parsePositiveInt(fields.id);
  const messageId =
    parsePositiveInt(fields.MESSAGE_ID) ??
    parsePositiveInt(fields.message_id) ??
    parsePositiveInt(fields.Message_Id);
  const taskId = readTaskIdFromBody(body, fields, { allowIdAsTask: false });
  if (!taskId) return "no_task_id";
  if (commentItemId || messageId) return null;
  return "no_comment_id";
}

export function parseB24WebhookBody(body: Record<string, unknown>): ParsedB24Webhook | null {
  const eventRaw = normalizedEvent(body);
  if (eventRaw !== "ONTASKADD" && eventRaw !== "ONTASKUPDATE" && eventRaw !== "ONTASKCOMMENTADD") return null;

  const fields = mergeFieldRecords(fieldsAfterRecord(body), parametersRecord(body));

  if (eventRaw === "ONTASKCOMMENTADD") {
    const commentItemId = parsePositiveInt(fields.ID) ?? parsePositiveInt(fields.id);
    const messageId =
      parsePositiveInt(fields.MESSAGE_ID) ??
      parsePositiveInt(fields.message_id) ??
      parsePositiveInt(fields.Message_Id);
    const taskId = readTaskIdFromBody(body, fields, { allowIdAsTask: false });
    const viaTaskChat = Boolean(messageId && !commentItemId);
    const commentId = commentItemId ?? messageId;
    if (!taskId || !commentId) return null;
    return {
      kind: eventRaw,
      taskId,
      commentItemId: commentItemId ?? null,
      messageId: messageId ?? null,
      commentId,
      viaTaskChat,
    };
  }

  const taskId = readTaskIdFromBody(body, fields, { allowIdAsTask: true });
  if (!taskId) return null;
  return {
    kind: eventRaw as "ONTASKADD" | "ONTASKUPDATE",
    taskId,
    commentItemId: null,
    messageId: null,
    commentId: null,
    viaTaskChat: false,
  };
}

export function buildDedupKey(parsed: ParsedB24Webhook): string {
  if (parsed.kind === "ONTASKCOMMENTADD" && parsed.commentId) {
    if (parsed.viaTaskChat) return `chatmsg:${parsed.taskId}:${parsed.commentId}`;
    return `comment:${parsed.taskId}:${parsed.commentId}`;
  }
  if (parsed.kind === "ONTASKUPDATE") return `task:update:${parsed.taskId}`;
  if (parsed.kind === "ONTASKADD") return `task:add:${parsed.taskId}`;
  return `task:${parsed.taskId}`;
}