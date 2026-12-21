import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export type OrkAgentB24Row = {
  agent_code: string;
  title: string;
  b24_user_id: number | null;
  b24_user_name: string;
  intake: boolean;
};

export async function loadIntakeCoordinatorB24UserId(db: Db): Promise<number | null> {
  const r = await db.query<{ b24_user_id: string | null }>(
    `SELECT b24_user_id::text FROM ork_agents WHERE section = 'ork' AND code = 'coordinator' AND active LIMIT 1`,
  );
  const raw = r.rows[0]?.b24_user_id;
  if (!raw) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function loadOrkAgentB24UserIdSet(db: Db): Promise<Set<number>> {
  const r = await db.query<{ b24_user_id: string }>(
    `SELECT b24_user_id::text FROM ork_agents WHERE section = 'ork' AND active AND b24_user_id IS NOT NULL`,
  );
  const set = new Set<number>();
  for (const row of r.rows) {
    const n = Number(row.b24_user_id);
    if (Number.isSafeInteger(n) && n > 0) set.add(n);
  }
  const settings = await db.query<{ agent_b24_user_id: string | null }>(
    `SELECT agent_b24_user_id::text FROM ork_settings WHERE id = 1`,
  );
  const legacy = settings.rows[0]?.agent_b24_user_id;
  if (legacy) {
    const n = Number(legacy);
    if (Number.isSafeInteger(n) && n > 0) set.add(n);
  }
  return set;
}

export async function isOrkAgentB24User(db: Db, b24UserId: number | null): Promise<boolean> {
  if (b24UserId == null) return false;
  const set = await loadOrkAgentB24UserIdSet(db);
  return set.has(b24UserId);
}

export async function listOrkAgentsB24ForSettings(db: Db): Promise<OrkAgentB24Row[]> {
  const r = await db.query<{ code: string; title: string; b24_user_id: string | null; b24_user_name: string }>(
    `SELECT code, title, b24_user_id::text, b24_user_name FROM ork_agents
      WHERE section = 'ork' AND active ORDER BY sort_order, code`,
  );
  return r.rows.map((row) => ({
    agent_code: row.code,
    title: row.title,
    b24_user_id: row.b24_user_id ? Number(row.b24_user_id) : null,
    b24_user_name: row.b24_user_name ?? "",
    intake: row.code === "coordinator",
  }));
}