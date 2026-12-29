/** Environment for the ORK claims section (Рекламации). Values are never logged. */

export type OrkConfig = {
  enabled: boolean;
  agentApiKey: string | null;
  agentWebhookUrl: string | null;
  agentWebhookToken: string | null;
  messengerDeliveryEnabled: boolean;
  b24SubtasksEnabled: boolean;
  publicOrigin: string;
  webhookWorkerEnabled: boolean;
  reminderWorkerEnabled: boolean;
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
  return {
    enabled: flag(env.ORK_ENABLED),
    agentApiKey: secret(env.ORK_AGENT_API_KEY, 32),
    agentWebhookUrl: httpsUrl(env.AGENT_WEBHOOK_URL, env),
    agentWebhookToken: secret(env.AGENT_WEBHOOK_TOKEN, 8),
    messengerDeliveryEnabled: flag(env.ORK_MESSENGER_DELIVERY_ENABLED ?? env.ORK_MAX_DELIVERY_ENABLED),
    b24SubtasksEnabled: flag(env.ORK_B24_SUBTASKS_ENABLED),
    publicOrigin: (env.ORK_PUBLIC_ORIGIN?.trim() || env.APP_ORIGIN?.trim() || "https://lk.tandoor.ru").replace(/\/$/, ""),
    webhookWorkerEnabled: flag(env.ORK_AGENT_WEBHOOK_WORKER_ENABLED, true),
    reminderWorkerEnabled: flag(env.ORK_APPROVAL_REMINDER_WORKER_ENABLED, true),
  };
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i += 1) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

/** Retry schedule after a failed attempt: 1, 5, 30 minutes; then failed. */
export const AGENT_WEBHOOK_RETRY_MINUTES = [1, 5, 30] as const;
export const AGENT_WEBHOOK_TIMEOUT_MS = 10_000;
export const AGENT_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
export const ORK_AGENT_JSON_LIMIT = "256kb";
