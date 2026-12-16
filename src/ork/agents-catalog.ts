import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";

type Db = Pool | PoolClient;

export type AgentCatalogItem = {
  code: string;
  section: string;
  title: string;
  responsibility: string;
  sort_order: number;
  active: boolean;
};

export async function syncAgentCatalog(db: Db, items: AgentCatalogItem[]): Promise<{ created: number; deactivated: number }> {
  if (!items.length) throw new OrkError(422, "VALIDATION_ERROR", "Список агентов пуст.");
  const codes = items.map((i) => i.code);
  let created = 0;
  for (const item of items) {
    const r = await db.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, last_seen_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (code) DO UPDATE SET
         section = EXCLUDED.section,
         title = EXCLUDED.title,
         responsibility = EXCLUDED.responsibility,
         sort_order = EXCLUDED.sort_order,
         active = TRUE,
         last_seen_at = NOW(),
         updated_at = NOW()
       RETURNING (xmax = 0) AS inserted`,
      [item.code, item.section, item.title, item.responsibility, item.sort_order, item.active],
    );
    if (r.rows[0]?.inserted) created += 1;
  }
  const off = await db.query(
    `UPDATE ork_agents SET active = FALSE, updated_at = NOW()
      WHERE code <> ALL($1::text[]) AND active`,
    [codes],
  );
  return { created, deactivated: off.rowCount ?? 0 };
}

/** Title kept on UPSERT when incoming name is empty or equals the agent code. */
export function agentTitleAfterUpsert(incomingTitle: string, agentCode: string, existingTitle: string): string {
  const t = incomingTitle.trim();
  if (t && t !== agentCode) return t;
  return existingTitle.trim() || t || agentCode;
}

export async function ensureAgentKnown(db: Db, code: string, title?: string): Promise<void> {
  const incoming = title?.trim() || code;
  await db.query(
    `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, last_seen_at)
     VALUES ($1, 'ork', $2, '', 999, TRUE, NOW())
     ON CONFLICT (code) DO UPDATE SET
       title = CASE
         WHEN EXCLUDED.title <> '' AND EXCLUDED.title IS DISTINCT FROM ork_agents.code THEN EXCLUDED.title
         ELSE ork_agents.title
       END,
       last_seen_at = NOW(),
       updated_at = NOW()`,
    [code, incoming],
  );
}