/** Environment for the ORK claims section (Рекламации). Values are never logged. */

export type OrkConfig = {
  enabled: boolean;
  agentApiKey: string | null;
  agentWebhookUrl: string | null;
  agentWebhookToken: string | null;
  maxBotToken: string | null;
  maxWebhookSecret: string | null;
  maxBotUsername: string | null;
  maxDeliveryEnabled: boolean;
  linkTokenPepper: string | null;
  linkTokenTtlMinutes: number;
  publicOrigin: string;
  webhookWorkerEnabled: boolean;
};

function flag(raw: string | undefined, fallback = false): boolean {
  const v = raw?.trim().toLowerCase();
  if (!v) return fallback;
  return v === "true" || v === "1" || v === "yes";
}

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
    // Plain HTTP only for local test doubles.
    if (url.protocol === "http:" && env.NODE_ENV === "test") return url.toString();
  } catch {
    return null;
  }
  return null;
}

export function loadOrkConfig(env: NodeJS.ProcessEnv = process.env): OrkConfig {
  const ttl = Number(env.ORK_MAX_LINK_TOKEN_TTL_MINUTES ?? "30");
  const username = env.ORK_MAX_BOT_USERNAME?.trim().replace(/^@+/, "") ?? "";
  return {
    enabled: flag(env.ORK_ENABLED),
    agentApiKey: secret(env.ORK_AGENT_API_KEY, 32),
    agentWebhookUrl: httpsUrl(env.AGENT_WEBHOOK_URL, env),
    agentWebhookToken: secret(env.AGENT_WEBHOOK_TOKEN, 8),
    maxBotToken: secret(env.ORK_MAX_BOT_TOKEN, 8),
    maxWebhookSecret: secret(env.ORK_MAX_WEBHOOK_SECRET, 16),
    maxBotUsername: /^[A-Za-z0-9_]{3,64}$/.test(username) ? username : null,
    maxDeliveryEnabled: flag(env.ORK_MAX_DELIVERY_ENABLED),
    linkTokenPepper: secret(env.ORK_MAX_LINK_TOKEN_PEPPER, 16),
    linkTokenTtlMinutes: Number.isInteger(ttl) && ttl >= 5 && ttl <= 1440 ? ttl : 30,
    publicOrigin: (env.ORK_PUBLIC_ORIGIN?.trim() || env.APP_ORIGIN?.trim() || "https://lk.tandoor.ru").replace(/\/$/, ""),
    webhookWorkerEnabled: flag(env.ORK_AGENT_WEBHOOK_WORKER_ENABLED, true),
  };
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i += 1) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

/** Retry schedule after a failed attempt: 1, 5, 15, 60 minutes; then failed. */
export const AGENT_WEBHOOK_RETRY_MINUTES = [1, 5, 15, 60] as const;
export const AGENT_WEBHOOK_TIMEOUT_MS = 10_000;
export const AGENT_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
export const ORK_AGENT_JSON_LIMIT = "256kb";
