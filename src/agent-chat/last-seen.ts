import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

const lastTouchAt = new Map<string, number>();

export function resetAgentChatLastSeenThrottleForTests(): void {
  lastTouchAt.clear();
}

export async function touchBuiltinAgentLastSeen(db: Db, code: "ork" | "kb"): Promise<void> {
  const now = Date.now();
  const prev = lastTouchAt.get(code) ?? 0;
  if (now - prev < 60_000) return;
  lastTouchAt.set(code, now);
  await db
    .query(
      `UPDATE agent_chat_agents SET last_seen_at = NOW()
        WHERE code = $1 AND deleted_at IS NULL`,
      [code],
    )
    .catch(() => undefined);
}

export async function touchAgentLastSeenById(db: Db, agentId: string): Promise<void> {
  const now = Date.now();
  const prev = lastTouchAt.get(agentId) ?? 0;
  if (now - prev < 60_000) return;
  lastTouchAt.set(agentId, now);
  await db
    .query(`UPDATE agent_chat_agents SET last_seen_at = NOW() WHERE id = $1::uuid AND deleted_at IS NULL`, [agentId])
    .catch(() => undefined);
}