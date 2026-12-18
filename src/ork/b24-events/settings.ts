import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export async function loadAgentB24UserId(db: Db): Promise<number | null> {
  const r = await db.query<{ agent_b24_user_id: string | null }>(
    `SELECT agent_b24_user_id::text FROM ork_settings WHERE id = 1`,
  );
  const raw = r.rows[0]?.agent_b24_user_id;
  if (!raw) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}