export class AgentChatValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentChatValidationError";
  }
}

export function parseMessageText(raw: unknown): string {
  if (raw === undefined || raw === null) throw new AgentChatValidationError("Укажите текст сообщения.");
  const text = String(raw).trim();
  if (!text) throw new AgentChatValidationError("Текст сообщения не может быть пустым.");
  if (text.length > 4000) throw new AgentChatValidationError("Текст сообщения не длиннее 4000 символов.");
  return text;
}

export function parseLimit(raw: unknown, fallback: number, max: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}