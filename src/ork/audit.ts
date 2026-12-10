import type { Pool, PoolClient } from "pg";

export type OrkAuditEntry = {
  channel: "agent_api" | "agent_webhook" | "max_in" | "max_out" | "telegram_in" | "telegram_out" | "lk";
  action: string;
  actorUserId?: string | null;
  target?: string | null;
  statusCode?: number | null;
  /** Metadata only: never secrets, tokens, phones, INN or free text. */
  details?: Record<string, unknown>;
};

export async function writeOrkAudit(db: Pool | PoolClient, entry: OrkAuditEntry): Promise<void> {
  try {
    await db.query(
      `INSERT INTO ork_audit_log (channel, action, actor_user_id, target, status_code, details)
       VALUES ($1, $2, $3::uuid, $4, $5, $6::jsonb)`,
      [
        entry.channel,
        entry.action.slice(0, 120),
        entry.actorUserId ?? null,
        entry.target ? entry.target.slice(0, 200) : null,
        entry.statusCode ?? null,
        JSON.stringify(entry.details ?? {}),
      ],
    );
  } catch {
    console.error("ORK audit: write failed");
  }
}
