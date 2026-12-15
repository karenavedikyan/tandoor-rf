/** Разбор SSE-потока Evo AI (POST /v1/chat, stream=true). */

export type EvoSseNamedEvent = {
  name: string;
  data: unknown;
};

export function appendEvoSseChunks(buffer: string, chunk: string): string {
  return buffer + chunk;
}

export function parseEvoSseBlocks(buffer: string): { events: EvoSseNamedEvent[]; remainder: string } {
  const events: EvoSseNamedEvent[] = [];
  let working = buffer;
  for (;;) {
    const sep = working.indexOf("\n\n");
    if (sep < 0) break;
    const block = working.slice(0, sep);
    working = working.slice(sep + 2);
    const parsed = parseEvoSseBlock(block);
    if (parsed) events.push(parsed);
  }
  return { events, remainder: working };
}

function parseEvoSseBlock(block: string): EvoSseNamedEvent | null {
  const lines = block.split("\n");
  let eventName = "message";
  const dataLines: string[] = [];
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (!dataLines.length) return null;
  const payload = dataLines.join("\n");
  try {
    return { name: eventName, data: JSON.parse(payload) as unknown };
  } catch {
    return null;
  }
}

export function evoToolNameFromCalled(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const tool = (data as Record<string, unknown>).tool;
  if (typeof tool === "string" && tool.trim()) return tool.trim();
  return null;
}

export function evoDialogIdFromPayload(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const id = (data as Record<string, unknown>).dialog_id;
  if (typeof id === "string" && id.trim()) return id.trim();
  return null;
}

export function evoAnswerTextDelta(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const text = (data as Record<string, unknown>).text;
  if (typeof text !== "string" || !text) return null;
  return text;
}

export function evoFailureMessage(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const err = (data as Record<string, unknown>).error;
  if (!err || typeof err !== "object" || Array.isArray(err)) return null;
  const code = (err as Record<string, unknown>).code;
  return typeof code === "string" ? code : null;
}