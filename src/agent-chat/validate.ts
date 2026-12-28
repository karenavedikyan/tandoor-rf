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

export function normalizeAgentOrGroupName(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

export function parseAgentName(raw: unknown): string {
  const name = normalizeAgentOrGroupName(raw);
  if (!name) throw new AgentChatValidationError("Введите имя агента.");
  if (name.length > 40) throw new AgentChatValidationError("Имя агента не длиннее 40 символов.");
  return name;
}

export function parseGroupName(raw: unknown): string {
  const name = normalizeAgentOrGroupName(raw);
  if (!name) throw new AgentChatValidationError("Введите название группы.");
  if (name.length > 40) throw new AgentChatValidationError("Название группы не длиннее 40 символов.");
  return name;
}

export function parseGroupMemberCodes(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new AgentChatValidationError("Выберите хотя бы одного агента.");
  const codes = [...new Set(raw.map((x) => String(x ?? "").trim()).filter(Boolean))];
  if (!codes.length) throw new AgentChatValidationError("Выберите хотя бы одного агента.");
  return codes;
}

export function parseAgentProfileText(raw: unknown, label: string, max: number, required = false): string {
  if (raw === undefined || raw === null || raw === "") {
    if (required) throw new AgentChatValidationError(`Укажите ${label}.`);
    return "";
  }
  const text = String(raw).trim();
  if (required && !text) throw new AgentChatValidationError(`Укажите ${label}.`);
  if (text.length > max) throw new AgentChatValidationError(`${label} не длиннее ${max} символов.`);
  return text;
}

export function parseConnectPermissions(raw: Record<string, unknown>): {
  ork_team: boolean;
  perm_read_claims: boolean;
  perm_write_stage_chat: boolean;
  perm_give_conclusion: boolean;
} {
  function cb(v: unknown, fallback: boolean): boolean {
    if (v === undefined || v === null) return fallback;
    if (typeof v !== "boolean") throw new AgentChatValidationError("Галочки прав: true или false.");
    return v;
  }
  return {
    ork_team: cb(raw.ork_team, true),
    perm_read_claims: cb(raw.perm_read_claims, true),
    perm_write_stage_chat: cb(raw.perm_write_stage_chat, false),
    perm_give_conclusion: cb(raw.perm_give_conclusion, true),
  };
}

export function parseOptionalSignalUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.length > 2048) throw new AgentChatValidationError("Адрес сигнала не длиннее 2048 символов.");
  return s;
}

export function validateConnectSignalPair(url: string | null, token: string | null): void {
  const hasUrl = Boolean(url && url.trim());
  const hasTok = Boolean(token && token.trim());
  if (hasUrl && !hasTok) {
    throw new AgentChatValidationError("Укажите секретный токен вместе с адресом сигнала.");
  }
  if (hasTok && !hasUrl) {
    throw new AgentChatValidationError("Укажите адрес сигнала вместе с секретным токеном.");
  }
}

export function parseOptionalSignalToken(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const token = String(raw).trim();
  if (!token) return null;
  if (token.length < 8 || token.length > 512) {
    throw new AgentChatValidationError("Секретный токен — от 8 до 512 символов.");
  }
  if (!/^[\x21-\x7E]+$/.test(token)) {
    throw new AgentChatValidationError("Секретный токен содержит недопустимые символы.");
  }
  return token;
}

export function parseSignalWebhookToken(raw: unknown): string {
  if (raw === undefined || raw === null) {
    throw new AgentChatValidationError("Укажите секретный токен.");
  }
  const token = String(raw).trim();
  if (token.length < 8 || token.length > 512) {
    throw new AgentChatValidationError("Секретный токен — от 8 до 512 символов.");
  }
  if (!/^[\x21-\x7E]+$/.test(token)) {
    throw new AgentChatValidationError("Секретный токен содержит недопустимые символы.");
  }
  return token;
}