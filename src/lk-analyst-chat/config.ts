/** LK in-app analyst chat (read-only). Secrets from env are never logged. */

export type LkAnalystChatConfig = {
  enabled: boolean;
  provider: string;
  model: string;
  apiUrl: string | null;
  apiKey: string | null;
  evoApiUrl: string | null;
  evoApiKey: string | null;
  maxToolCallsPerTurn: number;
  maxOutputChars: number;
  maxUserMessageChars: number;
  rateLimitPerMinute: number;
};

const DEFAULT_EVO_API_URL = "https://api.evo-ai.ru";

function flag(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  if (!v) return false;
  return v === "true" || v === "1" || v === "yes";
}

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

function secret(raw: string | undefined): string | null {
  const v = raw?.trim();
  if (!v || v.length < 8 || v.length > 512) return null;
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

function evoBaseUrl(raw: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const v = raw?.trim() || DEFAULT_EVO_API_URL;
  return httpsUrl(v, env);
}

export function loadLkAnalystChatConfig(env: NodeJS.ProcessEnv = process.env): LkAnalystChatConfig {
  return {
    enabled: flag(env.LK_ANALYST_CHAT_ENABLED),
    provider: (env.LK_ANALYST_CHAT_PROVIDER?.trim() || "openai_compatible").toLowerCase(),
    model: env.LK_ANALYST_CHAT_MODEL?.trim() || "gpt-4o-mini",
    apiUrl: httpsUrl(env.LK_ANALYST_CHAT_API_URL, env),
    apiKey: secret(env.LK_ANALYST_CHAT_API_KEY),
    evoApiUrl: evoBaseUrl(env.LK_ANALYST_CHAT_EVO_API_URL, env),
    evoApiKey: secret(env.LK_ANALYST_CHAT_EVO_API_KEY),
    maxToolCallsPerTurn: positiveInt(env.LK_ANALYST_CHAT_MAX_TOOL_CALLS, 5, 20),
    maxOutputChars: positiveInt(env.LK_ANALYST_CHAT_MAX_OUTPUT_CHARS, 8000, 32_000),
    maxUserMessageChars: positiveInt(env.LK_ANALYST_CHAT_MAX_USER_MESSAGE_CHARS, 4000, 16_000),
    rateLimitPerMinute: positiveInt(env.LK_ANALYST_CHAT_RATE_LIMIT_PER_MINUTE, 10, 120),
  };
}

export function isLkAnalystChatConfigured(config: LkAnalystChatConfig): boolean {
  if (config.provider === "evo") {
    return Boolean(config.evoApiUrl && config.evoApiKey);
  }
  return Boolean(config.apiUrl && config.apiKey && config.model);
}