import type { Pool } from "pg";
import type { ParsedB24Webhook } from "./parse";
import { buildDedupKey } from "./parse";

export async function tryClaimInboundDedup(pool: Pool, parsed: ParsedB24Webhook): Promise<boolean> {
  const key = buildDedupKey(parsed);
  const ins = await pool.query(
    `INSERT INTO ork_b24_inbound_dedup (dedup_key, event_kind, b24_task_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (dedup_key) DO NOTHING
     RETURNING dedup_key`,
    [key, parsed.kind, parsed.taskId],
  );
  return Boolean(ins.rows[0]);
}