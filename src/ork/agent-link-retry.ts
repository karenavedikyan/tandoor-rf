import type { Pool } from "pg";
import { attemptAgentDelivery } from "./agent-webhook";
import { writeOrkAudit } from "./audit";
import { OrkError } from "./errors";
import { loadOrkSettings } from "./service";

export type AgentWebhookRetryOutcome = {
  total: number;
  delivered: number;
  lastErrorCode: string | null;
};

export async function retryFailedAgentWebhookDeliveries(
  pool: Pool,
  actorUserId: string,
): Promise<AgentWebhookRetryOutcome> {
  const settings = await loadOrkSettings(pool);
  if (settings.executor === "cowork") {
    throw new OrkError(409, "EXECUTOR_INACTIVE", "Повторная доставка агентам недоступна: работает Cowork.");
  }
  const r = await pool.query<{ id: string }>(
    `UPDATE ork_agent_webhook_outbox
        SET status = 'pending', attempts = 0, next_attempt_at = NOW(), locked_until = NULL, updated_at = NOW()
      WHERE status = 'failed'
      RETURNING id::text`,
  );
  if (!r.rowCount) {
    throw new OrkError(409, "NOT_FAILED", "Нет недоставленных событий.");
  }
  await writeOrkAudit(pool, { channel: "lk", action: "agent_link.retry", actorUserId });

  const ids = r.rows.map((row) => Number(row.id));
  let delivered = 0;
  for (const id of ids) {
    const status = await attemptAgentDelivery(pool, id);
    if (status === "delivered") delivered += 1;
  }

  let lastErrorCode: string | null = null;
  if (delivered < ids.length) {
    const err = await pool.query<{ last_error: string | null }>(
      `SELECT last_error FROM ork_agent_webhook_outbox
        WHERE id = ANY($1::int[]) AND status <> 'delivered'
        ORDER BY updated_at DESC LIMIT 1`,
      [ids],
    );
    lastErrorCode = err.rows[0]?.last_error ?? "DELIVERY_FAILED";
  }

  return { total: ids.length, delivered, lastErrorCode };
}