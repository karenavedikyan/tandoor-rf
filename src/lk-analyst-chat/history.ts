export type ClientChatHistoryMessage = {
  role: "user" | "assistant";
  content: string;
};

export const CLIENT_HISTORY_MAX_MESSAGES = 20;
export const CLIENT_HISTORY_MAX_TOTAL_CHARS = 12_000;

export function normalizeClientHistory(raw: unknown): ClientChatHistoryMessage[] {
  if (!Array.isArray(raw)) return [];

  const parsed: ClientChatHistoryMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const role = (item as { role?: unknown }).role;
    const content = (item as { content?: unknown }).content;
    if (role !== "user" && role !== "assistant") continue;
    if (typeof content !== "string") continue;
    const trimmed = content.trim();
    if (!trimmed) continue;
    parsed.push({ role, content: trimmed });
  }

  let slice = parsed.slice(-CLIENT_HISTORY_MAX_MESSAGES);
  while (slice.length > 0 && totalChars(slice) > CLIENT_HISTORY_MAX_TOTAL_CHARS) {
    slice = slice.slice(1);
  }
  return slice;
}

function totalChars(messages: ClientChatHistoryMessage[]): number {
  return messages.reduce((sum, m) => sum + m.content.length, 0);
}