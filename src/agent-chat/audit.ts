import type { Pool, PoolClient } from "pg";
import { writeOrkAudit } from "../ork/audit";

export async function writeAgentChatAudit(
  db: Pool | PoolClient,
  input: {
    action: string;
    actorUserId: string;
    target?: string | null;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await writeOrkAudit(db, {
    channel: "lk",
    action: input.action,
    actorUserId: input.actorUserId,
    target: input.target ?? null,
    details: input.details ?? {},
  });
}