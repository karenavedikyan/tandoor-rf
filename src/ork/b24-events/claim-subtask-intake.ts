import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

/** True when Bitrix task must not become a new ORK claim (known subtask or child of claim task). */
export async function isClaimB24SubtaskIntakeBlocked(db: Db, taskId: number, parentTaskId?: number | null): Promise<boolean> {
  const known = await db.query(`SELECT 1 FROM ork_claim_subtasks WHERE b24_task_id = $1 LIMIT 1`, [taskId]);
  if (known.rows[0]) return true;
  const parent = parentTaskId ?? null;
  if (parent === null || !Number.isSafeInteger(parent) || parent <= 0) return false;
  const parentClaim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1 LIMIT 1`, [parent]);
  return Boolean(parentClaim.rows[0]);
}