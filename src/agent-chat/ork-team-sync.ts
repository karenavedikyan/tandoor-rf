import type { PoolClient } from "pg";
import type { AgentConnectInput } from "./connect-profile";

type Db = { query: PoolClient["query"] };

export async function syncOrkTeamRow(
  db: Db,
  code: string,
  name: string,
  input: AgentConnectInput,
): Promise<void> {
  const active = input.ork_team;
  await db.query(
    `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, ui_managed, last_seen_at)
     VALUES ($1, 'ork', $2, $3, 900, $4, TRUE, NOW())
     ON CONFLICT (code) DO UPDATE SET
       title = EXCLUDED.title,
       responsibility = EXCLUDED.responsibility,
       active = EXCLUDED.active,
       ui_managed = TRUE,
       updated_at = NOW()`,
    [code, name, input.role_note.trim(), active],
  );
}

export async function deactivateOrkTeamRow(db: Db, code: string): Promise<void> {
  await db.query(
    `UPDATE ork_agents SET active = FALSE, updated_at = NOW() WHERE code = $1 AND ui_managed`,
    [code],
  );
}

export async function loadUiManagedAgentCodes(db: Db): Promise<Set<string>> {
  const r = await db.query<{ code: string }>(
    // через to_jsonb: приём карточки работает и до миграции 122
    `SELECT a.code FROM ork_agents a WHERE to_jsonb(a)->>'ui_managed' = 'true' AND a.section = 'ork'`,
  );
  return new Set(r.rows.map((row) => row.code));
}