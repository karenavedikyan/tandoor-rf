import type { Pool } from "pg";
import type { LkAnalystChatConfig } from "./config";
import { loadLkAnalystChatConfig, isLkAnalystChatConfigured as isEnvConfigured } from "./config";
import { loadActiveLkAnalystChatConnection } from "./connection-store";
import type { LkAnalystChatConnectionCredentials } from "./connection-types";

const PERPLEXITY_DEFAULT_URL = "https://api.perplexity.ai/chat/completions";

export type ResolvedLkAnalystChatConfig = {
  config: LkAnalystChatConfig;
  credentials: LkAnalystChatConnectionCredentials | null;
  source: "env" | "db";
};

function overlayDbConnection(
  base: LkAnalystChatConfig,
  row: LkAnalystChatConnectionCredentials,
): LkAnalystChatConfig {
  const next = { ...base };
  if (row.type === "evo") {
    next.provider = "evo";
    next.evoApiUrl = row.apiUrl ?? base.evoApiUrl;
    next.evoApiKey = row.apiKey;
    return next;
  }
  if (row.type === "perplexity") {
    next.provider = "perplexity";
    next.apiUrl = row.apiUrl ?? PERPLEXITY_DEFAULT_URL;
    next.apiKey = row.apiKey;
    next.model = row.model || base.model;
    return next;
  }
  if (row.type === "anthropic") {
    next.provider = "anthropic";
    next.apiUrl = row.apiUrl ?? "https://api.anthropic.com/v1/messages";
    next.apiKey = row.apiKey;
    next.model = row.model || base.model;
    return next;
  }
  next.provider = "openai_compatible";
  next.apiUrl = row.apiUrl;
  next.apiKey = row.apiKey;
  next.model = row.model || base.model;
  return next;
}

export async function resolveLkAnalystChatConfig(
  pool: Pool | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedLkAnalystChatConfig> {
  const base = loadLkAnalystChatConfig(env);
  if (!pool) {
    return { config: base, credentials: null, source: "env" };
  }
  try {
    const active = await loadActiveLkAnalystChatConnection(pool);
    if (!active) {
      return { config: base, credentials: null, source: "env" };
    }
    return {
      config: overlayDbConnection(base, active),
      credentials: active,
      source: "db",
    };
  } catch {
    return { config: base, credentials: null, source: "env" };
  }
}

export function isResolvedLkAnalystChatConfigured(resolved: ResolvedLkAnalystChatConfig): boolean {
  if (resolved.source === "db") {
    const c = resolved.config;
    if (resolved.credentials?.type === "evo") {
      return Boolean(c.evoApiUrl && c.evoApiKey);
    }
    return Boolean(c.apiUrl && c.apiKey && c.model);
  }
  return isEnvConfigured(resolved.config);
}