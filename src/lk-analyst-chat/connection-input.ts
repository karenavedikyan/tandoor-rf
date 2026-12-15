import type { LkAnalystChatConnectionType } from "./connection-types";
import { LK_ANALYST_CHAT_CONNECTION_TYPES } from "./connection-types";

const DEFAULT_EVO_URL = "https://api.evo-ai.ru";
const PERPLEXITY_URL = "https://api.perplexity.ai/chat/completions";

function httpsUrl(raw: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol === "https:") return url.toString();
    if (url.protocol === "http:" && env.NODE_ENV === "test") return url.toString();
  } catch {
    return null;
  }
  return null;
}

export type ParsedConnectionInput =
  | {
      ok: true;
      type: LkAnalystChatConnectionType;
      label: string;
      apiUrl: string | null;
      model: string | null;
      apiKey: string;
      replaceConnectionId: string | null;
    }
  | { ok: false; message: string };

export function parseConnectionSaveBody(
  body: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ParsedConnectionInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, message: "Некорректное тело запроса." };
  }
  const b = body as Record<string, unknown>;
  const typeRaw = typeof b.type === "string" ? b.type.trim().toLowerCase() : "";
  if (!LK_ANALYST_CHAT_CONNECTION_TYPES.includes(typeRaw as LkAnalystChatConnectionType)) {
    return { ok: false, message: "Выберите тип подключения." };
  }
  const type = typeRaw as LkAnalystChatConnectionType;
  const label =
    typeof b.label === "string" && b.label.trim() ? b.label.trim().slice(0, 120) : "Подключение";
  const apiKey = typeof b.apiKey === "string" ? b.apiKey.trim() : "";
  if (apiKey.length < 8 || apiKey.length > 512) {
    return { ok: false, message: "Укажите API-ключ (от 8 до 512 символов)." };
  }
  const replaceConnectionId =
    typeof b.replaceConnectionId === "string" && b.replaceConnectionId.trim()
      ? b.replaceConnectionId.trim()
      : null;

  if (type === "evo") {
    const urlRaw = typeof b.apiUrl === "string" && b.apiUrl.trim() ? b.apiUrl.trim() : DEFAULT_EVO_URL;
    const apiUrl = httpsUrl(urlRaw, env);
    if (!apiUrl) return { ok: false, message: "Укажите корректный HTTPS-адрес Evo." };
    return { ok: true, type, label, apiUrl, model: null, apiKey, replaceConnectionId };
  }

  const model = typeof b.model === "string" ? b.model.trim() : "";
  if (!model || model.length > 120) {
    return { ok: false, message: "Укажите модель." };
  }

  if (type === "perplexity") {
    const urlRaw =
      typeof b.apiUrl === "string" && b.apiUrl.trim() ? b.apiUrl.trim() : PERPLEXITY_URL;
    const apiUrl = httpsUrl(urlRaw, env) ?? PERPLEXITY_URL;
    return { ok: true, type, label, apiUrl, model, apiKey, replaceConnectionId };
  }

  const urlRaw = typeof b.apiUrl === "string" ? b.apiUrl.trim() : "";
  const apiUrl = httpsUrl(urlRaw, env);
  if (!apiUrl) return { ok: false, message: "Укажите корректный HTTPS-адрес API." };

  return { ok: true, type, label, apiUrl, model, apiKey, replaceConnectionId };
}