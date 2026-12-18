import type { Pool } from "pg";

export type B24ReviewRow = {
  b24_task_id: number;
  title: string;
  responsible_b24_id: number | null;
  responsible_name: string;
  reason: string;
  received_at: string;
};

export async function listOpenB24ReviewItems(pool: Pool, limit = 200): Promise<B24ReviewRow[]> {
  const r = await pool.query<{
    b24_task_id: string;
    title: string;
    responsible_b24_id: string | null;
    responsible_name: string;
    reason: string;
    received_at: Date;
  }>(
    `SELECT b24_task_id::text, title, responsible_b24_id::text, responsible_name, reason, received_at
       FROM ork_b24_review_queue
      WHERE resolved_at IS NULL
      ORDER BY received_at DESC
      LIMIT $1`,
    [limit],
  );
  return r.rows.map((row) => ({
    b24_task_id: Number(row.b24_task_id),
    title: row.title,
    responsible_b24_id: row.responsible_b24_id ? Number(row.responsible_b24_id) : null,
    responsible_name: row.responsible_name,
    reason: row.reason,
    received_at: row.received_at.toISOString(),
  }));
}