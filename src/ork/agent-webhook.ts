import type { Pool, PoolClient } from "pg";
import { onOrkAgentWebhookFailed } from "../admin-tasks/hooks";
import {
  AGENT_WEBHOOK_MAX_BODY_BYTES,
  AGENT_WEBHOOK_RETRY_MINUTES,
  AGENT_WEBHOOK_TIMEOUT_MS,
  loadOrkConfig,
} from "./config";
import { writeOrkAudit } from "./audit";
import { loadOrkExecutor } from "./executor";

type Db = Pool | PoolClient;

let fetchOverride: typeof fetch | undefined;

export function setOrkWebhookFetchForTests(impl: typeof fetch | undefined): void {
  fetchOverride = impl;
}

/** Delivery id: latin letters, digits and ._:- only, up to 128 characters; stable across retries. */
export function buildDeliveryId(...parts: Array<string | number>): string {
  return parts
    .map((p) => String(p).replace(/[^A-Za-z0-9._:-]/g, "-"))
    .join(":")
    .slice(0, 128);
}

function fitBody(payload: Record<string, unknown>): Record<string, unknown> {
  let json = JSON.stringify(payload);
  if (Buffer.byteLength(json, "utf8") <= AGENT_WEBHOOK_MAX_BODY_BYTES) return payload;
  const trimmed: Record<string, unknown> = { ...payload, truncated: true };
  for (const key of ["edited_draft_text", "comment", "text"]) {
    if (typeof trimmed[key] === "string") trimmed[key] = (trimmed[key] as string).slice(0, 50_000);
  }
  json = JSON.stringify(trimmed);
  if (Buffer.byteLength(json, "utf8") <= AGENT_WEBHOOK_MAX_BODY_BYTES) return trimmed;
  for (const key of ["edited_draft_text", "comment", "text"]) {
    if (typeof trimmed[key] === "string") trimmed[key] = (trimmed[key] as string).slice(0, 10_000);
  }
  return trimmed;
}

export async function enqueueAgentEvent(
  db: Db,
  deliveryId: string,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<number | null> {
  const result = await db.query<{ id: string }>(
    `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (delivery_id) DO NOTHING
     RETURNING id::text`,
    [deliveryId, eventType, JSON.stringify(fitBody(payload))],
  );
  return result.rows[0] ? Number(result.rows[0].id) : null;
}

/** Attempts one delivery of a due outbox row. Returns the resulting status. */
export async function attemptAgentDelivery(pool: Pool, outboxId: number): Promise<"delivered" | "pending" | "failed" | "skipped"> {
  if ((await loadOrkExecutor(pool)) === "cowork") return "skipped";
  const claimed = await pool.query<{ delivery_id: string; event_type: string; payload: unknown; attempts: number }>(
    `UPDATE ork_agent_webhook_outbox
        SET locked_until = NOW() + INTERVAL '30 seconds', updated_at = NOW()
      WHERE id = $1 AND status = 'pending' AND next_attempt_at <= NOW()
        AND (locked_until IS NULL OR locked_until < NOW())
      RETURNING delivery_id, event_type, payload, attempts`,
    [outboxId],
  );
  const row = claimed.rows[0];
  if (!row) return "skipped";
  const config = loadOrkConfig();
  let httpStatus: number | null = null;
  let error: string | null = null;
  if (!config.agentWebhookUrl || !config.agentWebhookToken) {
    error = "NOT_CONFIGURED";
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AGENT_WEBHOOK_TIMEOUT_MS);
    try {
      const response = await (fetchOverride ?? fetch)(config.agentWebhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Pplx-Automation-Webhook-Token": config.agentWebhookToken,
          "x-pplx-webhook-delivery-id": row.delivery_id,
        },
        body: JSON.stringify(row.payload),
        signal: controller.signal,
        redirect: "error",
      });
      httpStatus = response.status;
      await response.arrayBuffer().catch(() => undefined);
      if (response.status < 200 || response.status >= 300) error = `HTTP_${response.status}`;
    } catch (e) {
      error = e instanceof Error && e.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR";
    } finally {
      clearTimeout(timer);
    }
  }
  const attempts = row.attempts + 1;
  let status: "delivered" | "pending" | "failed";
  if (!error) {
    status = "delivered";
    await pool.query(
      `UPDATE ork_agent_webhook_outbox SET status='delivered', attempts=$2, delivered_at=NOW(),
         consumed_by='agents', last_http_status=$3, last_error=NULL, locked_until=NULL, updated_at=NOW() WHERE id=$1`,
      [outboxId, attempts, httpStatus],
    );
    if (row.event_type === "claim.chat_message") {
      const { onAgentChatWebhookDelivered } = await import("./claim-chat");
      await onAgentChatWebhookDelivered(pool, row.delivery_id);
    }
  } else {
    const delay = AGENT_WEBHOOK_RETRY_MINUTES[attempts - 1];
    status = delay === undefined ? "failed" : "pending";
    await pool.query(
      `UPDATE ork_agent_webhook_outbox SET status=$2, attempts=$3, last_http_status=$4, last_error=$5,
         next_attempt_at = CASE WHEN $6::int IS NULL THEN next_attempt_at ELSE NOW() + make_interval(mins => $6::int) END,
         locked_until=NULL, updated_at=NOW() WHERE id=$1`,
      [outboxId, status, attempts, httpStatus, error, delay ?? null],
    );
  }
  await writeOrkAudit(pool, {
    channel: "agent_webhook",
    action: `deliver.${row.event_type}`,
    target: row.delivery_id,
    statusCode: httpStatus,
    details: { attempt: attempts, result: status, error },
  });
  if (status === "failed") {
    await onOrkAgentWebhookFailed(pool);
  }
  return status;
}

export function deliverSoon(pool: Pool, outboxId: number | null): void {
  if (outboxId === null) return;
  void attemptAgentDelivery(pool, outboxId).catch(() => console.error("ORK agent webhook: delivery attempt failed"));
}

export async function deliverDueAgentEvents(pool: Pool, limit = 20): Promise<number> {
  const due = await pool.query<{ id: string }>(
    `SELECT id::text FROM ork_agent_webhook_outbox
      WHERE status='pending' AND next_attempt_at <= NOW() AND (locked_until IS NULL OR locked_until < NOW())
      ORDER BY next_attempt_at LIMIT $1`,
    [limit],
  );
  for (const row of due.rows) await attemptAgentDelivery(pool, Number(row.id));
  return due.rows.length;
}

export function startOrkAgentWebhookWorker(pool: Pool, intervalMs = 20_000): { stop: () => void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void deliverDueAgentEvents(pool)
      .catch(() => console.error("ORK agent webhook worker: tick failed"))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
