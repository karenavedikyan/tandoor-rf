import type { Pool, PoolClient } from "pg";
import { fetchB24Task, type FetchB24TaskFailureMode } from "./task-fetch";

type Db = Pool | PoolClient;

const MAX_PARENT_DEPTH = 5;

export type ClaimSubtaskIntakeWalkOpts = {
  failureMode?: FetchB24TaskFailureMode;
  singleAttempt?: boolean;
  transportMaxAttempts?: number;
};

async function b24TaskIsKnownClaim(db: Db, b24TaskId: number): Promise<boolean> {
  const r = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1 LIMIT 1`, [b24TaskId]);
  return Boolean(r.rows[0]);
}

async function b24TaskIsKnownSubtask(db: Db, b24TaskId: number): Promise<boolean> {
  const r = await db.query(`SELECT 1 FROM ork_claim_subtasks WHERE b24_task_id = $1 LIMIT 1`, [b24TaskId]);
  return Boolean(r.rows[0]);
}

async function ancestorBlocksClaimIntake(db: Db, ancestorId: number): Promise<boolean> {
  if (await b24TaskIsKnownClaim(db, ancestorId)) return true;
  if (await b24TaskIsKnownSubtask(db, ancestorId)) return true;
  return false;
}

/** True when Bitrix task must not become a new ORK claim (known subtask or under claim/subtask chain). */
export async function isClaimB24SubtaskIntakeBlocked(
  db: Db,
  taskId: number,
  startParentId: number | null | undefined,
  walkOpts: ClaimSubtaskIntakeWalkOpts = {},
): Promise<boolean> {
  if (await b24TaskIsKnownSubtask(db, taskId)) return true;

  let parentId = startParentId ?? null;
  if (parentId === null || !Number.isSafeInteger(parentId) || parentId <= 0) return false;

  const visited = new Set<number>([taskId]);
  const failureMode = walkOpts.failureMode ?? "audit_only";

  for (let depth = 0; depth < MAX_PARENT_DEPTH; depth++) {
    if (visited.has(parentId)) break;
    visited.add(parentId);

    if (await ancestorBlocksClaimIntake(db, parentId)) return true;

    const parentTask = await fetchB24Task(db, parentId, null, {
      failureMode,
      singleAttempt: walkOpts.singleAttempt ?? true,
      transportMaxAttempts: walkOpts.transportMaxAttempts ?? 1,
    });
    if (!parentTask) {
      return false;
    }
    parentId = parentTask.parentId;
    if (parentId === null || !Number.isSafeInteger(parentId) || parentId <= 0) break;
  }

  return false;
}