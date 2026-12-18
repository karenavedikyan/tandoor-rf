import { loadBitrix24Config } from "../../bitrix24/config";
import { callBitrix24Method } from "../../bitrix24/transport";
import type { Bitrix24AllowedMethod, Bitrix24TransportResult, Bitrix24WebhookConfig } from "../../bitrix24/types";
import type { PinnedRequestFn } from "../../bitrix24/pinned-request";
import { maybeSendAdminCopy } from "../admin-copy";
import { writeOrkAudit } from "../audit";
import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

let pinnedOverride: PinnedRequestFn | undefined;

export function setOrkB24ReadPinnedRequestForTests(impl: PinnedRequestFn | undefined): void {
  pinnedOverride = impl;
}

export function orkB24PinnedRequestForDownloads(): PinnedRequestFn | undefined {
  return pinnedOverride;
}

export async function orkB24Call(
  method: Bitrix24AllowedMethod,
  body: Record<string, unknown>,
): Promise<Bitrix24TransportResult> {
  const loaded = loadBitrix24Config();
  if (!loaded.ok) return { ok: false, code: "API_ERROR", message: loaded.message, retryable: false };
  const opts = pinnedOverride ? { pinnedRequest: pinnedOverride } : {};
  return callBitrix24Method(loaded.config, method, body, opts);
}

export async function orkB24CallWithRetries(
  method: Bitrix24AllowedMethod,
  body: Record<string, unknown>,
): Promise<Bitrix24TransportResult> {
  return orkB24Call(method, body);
}

export async function notifyB24ReadFailure(
  db: Db,
  context: { action: string; taskId: number; claimId?: string | null; testMode?: boolean },
  code: string,
): Promise<void> {
  const summary = `Б24: ошибка чтения (${context.action}) для задачи ${context.taskId}`;
  await writeOrkAudit(db, {
    channel: "lk",
    action: "b24.read_failed",
    target: String(context.taskId),
    details: { code, action: context.action },
  });
  if (context.claimId) {
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'b24_read_failed', $2, 'ЛК', $3::jsonb)`,
      [context.claimId, summary, JSON.stringify({ code, action: context.action })],
    );
  }
  await maybeSendAdminCopy(db, {
    kind: "agent_notify",
    text: summary,
    claimId: context.claimId ?? null,
    testMode: context.testMode,
  });
}

export function loadedBitrixConfig(): Bitrix24WebhookConfig | null {
  const loaded = loadBitrix24Config();
  return loaded.ok ? loaded.config : null;
}