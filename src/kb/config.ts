import { constantTimeEqual, loadOrkConfig } from "../ork/config";

export type KbConfig = {
  agentApiKey: string | null;
  agentWebhookUrl: string | null;
  agentWebhookToken: string | null;
  publicOrigin: string;
};

function secret(raw: string | undefined, min = 16): string | null {
  const v = raw?.trim();
  if (!v || v.length < min || v.length > 512 || !/^[\x21-\x7E]+$/.test(v)) return null;
  return v;
}

function httpsUrl(raw: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const v = raw?.trim();
  if (!v) return null;
  try {
    const url = new URL(v);
    if (url.protocol === "https:") return url.toString();
    if (url.protocol === "http:" && env.NODE_ENV === "test") return url.toString();
  } catch {
    return null;
  }
  return null;
}

export function loadKbConfig(env: NodeJS.ProcessEnv = process.env): KbConfig {
  return {
    agentApiKey: secret(env.KB_AGENT_API_KEY, 32),
    agentWebhookUrl: httpsUrl(env.KB_AGENT_WEBHOOK_URL, env),
    agentWebhookToken: secret(env.KB_AGENT_WEBHOOK_TOKEN, 8),
    publicOrigin: (env.ORK_PUBLIC_ORIGIN?.trim() || env.APP_ORIGIN?.trim() || "https://lk.tandoor.ru").replace(/\/$/, ""),
  };
}

export const KB_LIBRARIAN_AUTHOR = "Библиотекарь (ИИ)";
export const KB_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const KB_FILE_MIME_ALLOWED = new Set([
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/pdf",
  "image/jpeg",
  "image/png",
]);

export const KB_FILE_EXT_ALLOWED = new Set(["doc", "docx", "xls", "xlsx", "pdf", "jpg", "jpeg", "png"]);

export function kbAgentKeyMatches(provided: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const key = loadKbConfig(env).agentApiKey;
  if (!key) return false;
  return constantTimeEqual(provided, key);
}

export function orkAgentReadKeyMatches(provided: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const key = loadOrkConfig(env).agentApiKey;
  if (!key) return false;
  return constantTimeEqual(provided, key);
}