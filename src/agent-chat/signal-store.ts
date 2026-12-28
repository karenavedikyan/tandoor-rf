import type { Pool, PoolClient } from "pg";
import { decryptAgentChatSignalToken, isAgentChatSignalSecretConfigured } from "./signal-crypto";

type Db = Pool | PoolClient;

export type AgentSignalState = {
  configured: boolean;
  last_delivery_at: string | null;
  last_delivery_ok: boolean | null;
  last_delivery_error: string | null;
};

export function signalStateFromRow(row: {
  signal_webhook_url: string | null;
  signal_webhook_token_enc: string | null;
  signal_last_delivery_at: Date | null;
  signal_last_delivery_error: string | null;
}): AgentSignalState {
  const configured = Boolean(row.signal_webhook_url?.trim() && row.signal_webhook_token_enc?.trim());
  const at = row.signal_last_delivery_at?.toISOString() ?? null;
  if (!at) {
    return { configured, last_delivery_at: null, last_delivery_ok: null, last_delivery_error: null };
  }
  const err = row.signal_last_delivery_error;
  return {
    configured,
    last_delivery_at: at,
    last_delivery_ok: err ? false : true,
    last_delivery_error: err,
  };
}

export async function loadCustomAgentSignalTargets(
  db: Db,
  agentCode: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ url: string | null; token: string | null; builtin: boolean; deleted: boolean }> {
  const r = await db.query<{
    signal_webhook_url: string | null;
    signal_webhook_token_enc: string | null;
    builtin: boolean;
    deleted_at: Date | null;
  }>(
    `SELECT signal_webhook_url, signal_webhook_token_enc, builtin, deleted_at
       FROM agent_chat_agents WHERE code = $1`,
    [agentCode],
  );
  const row = r.rows[0];
  if (!row || row.builtin || row.deleted_at) {
    return { url: null, token: null, builtin: row?.builtin ?? false, deleted: Boolean(row?.deleted_at) };
  }
  const url = row.signal_webhook_url?.trim() || null;
  const enc = row.signal_webhook_token_enc?.trim() || null;
  if (!url || !enc) {
    return { url: null, token: null, builtin: false, deleted: false };
  }
  if (!isAgentChatSignalSecretConfigured(env)) {
    return { url, token: null, builtin: false, deleted: false };
  }
  try {
    const token = decryptAgentChatSignalToken(enc, env);
    return { url, token, builtin: false, deleted: false };
  } catch {
    return { url, token: null, builtin: false, deleted: false };
  }
}

export async function recordAgentSignalDeliveryOutcome(
  db: Db,
  agentCode: string,
  outcome: { ok: boolean; error: string | null },
): Promise<void> {
  await db.query(
    `UPDATE agent_chat_agents
        SET signal_last_delivery_at = NOW(),
            signal_last_delivery_error = $1
      WHERE code = $2 AND NOT builtin AND deleted_at IS NULL`,
    [outcome.ok ? null : outcome.error, agentCode],
  );
}