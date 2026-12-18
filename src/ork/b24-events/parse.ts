export type B24InboundEventKind = "ONTASKADD" | "ONTASKCOMMENTADD";

export type ParsedB24Webhook = {
  kind: B24InboundEventKind;
  taskId: number;
  commentId: number | null;
};

function readNested(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function parsePositiveInt(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

export function parseB24WebhookBody(body: Record<string, unknown>): ParsedB24Webhook | null {
  const eventRaw = typeof body.event === "string" ? body.event.trim().toUpperCase() : "";
  if (eventRaw !== "ONTASKADD" && eventRaw !== "ONTASKCOMMENTADD") return null;

  const after =
    readNested(body, ["data", "FIELDS_AFTER"]) ??
    readNested(body, ["data", "FIELDS_AFTER".toLowerCase()]) ??
    readNested(body, ["data", "fields_after"]);

  const afterRecord = after && typeof after === "object" ? (after as Record<string, unknown>) : {};

  let taskId =
    parsePositiveInt(afterRecord.ID) ??
    parsePositiveInt(afterRecord.id) ??
    parsePositiveInt(afterRecord.TASK_ID) ??
    parsePositiveInt(afterRecord.task_id);

  if (eventRaw === "ONTASKCOMMENTADD") {
    const commentId =
      parsePositiveInt(afterRecord.ID) ??
      parsePositiveInt(afterRecord.id);
    const commentTaskId =
      parsePositiveInt(afterRecord.TASK_ID) ??
      parsePositiveInt(afterRecord.task_id) ??
      parsePositiveInt(readNested(body, ["data", "TASK_ID"])) ??
      parsePositiveInt(readNested(body, ["data", "FIELDS_AFTER", "TASK_ID"]));
    if (!commentId || !commentTaskId) return null;
    return { kind: eventRaw, taskId: commentTaskId, commentId };
  }

  if (!taskId) return null;
  return { kind: eventRaw, taskId, commentId: null };
}

export function titleHasPretensionMarker(title: string): boolean {
  return title.toLocaleLowerCase("ru").includes("претенз");
}

export function buildDedupKey(parsed: ParsedB24Webhook): string {
  if (parsed.kind === "ONTASKCOMMENTADD" && parsed.commentId) {
    return `comment:${parsed.taskId}:${parsed.commentId}`;
  }
  return `task:${parsed.taskId}`;
}