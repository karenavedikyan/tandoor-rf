import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

/** Эксперт участвовал: комментарий от project_expert или такой сотрудник в согласующих. */
export async function isClaimProjectExpertEngaged(db: Db, claimId: string): Promise<boolean> {
  const fromComment = await db.query(
    `SELECT 1
       FROM ork_claim_events e
       JOIN ork_profiles p ON p.user_id = e.actor_user_id AND p.active
      WHERE e.claim_id = $1::uuid AND e.kind = 'comment'
        AND ('project_expert' = ANY (p.ork_roles) OR p.ork_role = 'project_expert')
      LIMIT 1`,
    [claimId],
  );
  if ((fromComment.rowCount ?? 0) > 0) return true;
  const fromApprover = await db.query(
    `SELECT 1
       FROM ork_approval_approvers aa
       JOIN ork_approvals a ON a.id = aa.approval_id
       JOIN ork_profiles p ON p.user_id = aa.user_id AND p.active
      WHERE a.claim_id = $1::uuid
        AND ('project_expert' = ANY (p.ork_roles) OR p.ork_role = 'project_expert')
      LIMIT 1`,
    [claimId],
  );
  return (fromApprover.rowCount ?? 0) > 0;
}