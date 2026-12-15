/** Сборка history для POST /api/lk-analyst-chat/message (клиентское состояние до нового вопроса). */

export type ClientUiChatMessage = {
  role: "user" | "assistant";
  content: string;
  typing?: boolean;
};

export type ClientChatHistoryPayload = {
  role: "user" | "assistant";
  content: string;
};

export function serializePriorChatHistory(
  messages: ClientUiChatMessage[],
  maxStored = 20,
): ClientChatHistoryPayload[] {
  const out: ClientChatHistoryPayload[] = [];
  for (const m of messages) {
    if (m.typing) continue;
    if (m.role !== "user" && m.role !== "assistant") continue;
    const content = typeof m.content === "string" ? m.content : "";
    if (m.role === "user") {
      const trimmed = content.trim();
      if (!trimmed) continue;
      out.push({ role: "user", content: trimmed });
      continue;
    }
    if (!content.trim()) continue;
    out.push({ role: "assistant", content });
  }
  return out.slice(-maxStored);
}