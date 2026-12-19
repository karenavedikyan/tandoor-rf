import type { Pool } from "pg";
import { loadAgentLinkStatus, type AgentLinkStatus } from "./agent-link-status";
import { writeOrkAudit } from "./audit";
import { OrkError } from "./errors";
import { loadOrkSettings } from "./service";

export async function retryFailedAgentWebhookDeliveries(
  pool: Pool,
  actorUserId: string,
): Promise<AgentLinkStatus> {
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
  return loadAgentLinkStatus(pool);
}