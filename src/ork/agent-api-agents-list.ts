import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export async function listOrkAgentsForAgentApi(db: Db): Promise<
  Array<{
    code: string;
    title: string;
    responsibility: string;
    when_to_call: string;
    active: boolean;
    ui_managed: boolean;
  }>
> {
  const r = await db.query<{
    code: string;
    title: string;
    responsibility: string;
    when_to_call: string | null;
    active: boolean;
    ui_managed: boolean;
  }>(
    `SELECT o.code, o.title, o.responsibility, COALESCE(a.when_to_call, '') AS when_to_call, o.active, o.ui_managed
       FROM ork_agents o
       LEFT JOIN agent_chat_agents a
         ON a.code = o.code AND a.deleted_at IS NULL AND a.ork_linked
      WHERE o.section = 'ork' AND o.active
      ORDER BY o.sort_order, o.code`,
  );
  return r.rows.map((row) => ({
    code: row.code,
    title: row.title,
    responsibility: row.responsibility,
    when_to_call: row.when_to_call ?? "",
    active: row.active,
    ui_managed: row.ui_managed,
  }));
}