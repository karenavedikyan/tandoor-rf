import type { Pool, PoolClient } from "pg";
import type { OrkActor } from "./access";
import { buildClaimVisibilitySql, userCanAccessClientGuid } from "./client-zone";
import { userHasOpenApprovalOnClaimSql } from "./pending-approval-sql";
import { userHasOpenAgentQuestionOnClaimSql } from "./pending-agent-question-sql";
import { actorIncludesFactoryClaims, claimCategoryVisibleToExpert, expertClaimVisibilitySql } from "./expert-scope";

type Db = Pool | PoolClient;

const ORK_FULL_ROLES = new Set(["ork_head", "sales_head", "ork_executor", "ork_admin"]);

export async function loadOrkNavAccess(db: Db, userId: string, lkRole: string, orkRole: string | null): Promise<{
  canEnter: boolean;
  canSettings: boolean;
  canSeeAgents: boolean;
  sections: string[];
}> {
  const canSettings = lkRole === "admin" || lkRole === "director";
  const pending = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_approval_approvers aa
       JOIN ork_approvals a ON a.id = aa.approval_id
      WHERE aa.user_id = $1::uuid AND a.status = 'pending'
        AND aa.decision IS NULL AND aa.closed_without_decision = FALSE`,
    [userId],
  );
  const pendingQ = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_agent_questions q
      JOIN ork_claims c ON c.id = q.claim_id
     WHERE q.status = 'open' AND c.archived_at IS NULL AND c.deleted_at IS NULL
       AND (q.addressee_user_id = $1::uuid OR EXISTS (
         SELECT 1 FROM user_work_settings ws
         WHERE ws.user_id = q.addressee_user_id AND ws.absent AND ws.deputy_user_id = $1::uuid
       ))`,
    [userId],
  );
  const hasPending = Number(pending.rows[0]?.n ?? 0) > 0 || Number(pendingQ.rows[0]?.n ?? 0) > 0;
  const orkTeam = Boolean(orkRole && ORK_FULL_ROLES.has(orkRole)) || lkRole === "admin";
  const canEnter =
    orkTeam || hasPending || canSettings || orkRole === "factory_coordinator" || orkRole === "project_expert";
  return { canEnter, canSettings, canSeeAgents: orkTeam || canSettings, sections: ["ork"] };
}

/** @deprecated use buildClaimVisibilitySql */
export function claimVisibilitySql(actor: OrkActor, startParam: number): { sql: string; params: unknown[] } {
  void startParam;
  if (actor.scope === "all" || actor.isAdmin) return { sql: "TRUE", params: [] };
  if (actor.scope === "factory") {
    return {
      sql: `(c.stage LIKE 'F%' OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%')
             OR c.agent_blocks @> '[{"agent":"factory"}]'::jsonb)`,
      params: [],
    };
  }
  if (actor.scope === "expert" || actor.scope === "combined") {
    return {
      sql: expertClaimVisibilitySql(startParam, actorIncludesFactoryClaims(actor)),
      params: [actor.expertCategories],
    };
  }
  return { sql: "FALSE", params: [] };
}

export async function canViewClaim(
  db: Db,
  actor: OrkActor,
  claim: { id: string; lk_client_guid: string | null; manager_b24_id: string | null },
): Promise<boolean> {
  if (actor.lkRole === "admin" || actor.lkRole === "director") return true;
  if (actor.scope === "all" || actor.isAdmin) return true;
  if (actor.scope === "factory") {
    const r = await db.query(
      `SELECT 1 FROM ork_claims c WHERE c.id = $1::uuid
         AND (c.stage LIKE 'F%' OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%'))`,
      [claim.id],
    );
    return (r.rowCount ?? 0) > 0;
  }
  if (actor.scope === "expert" || actor.scope === "combined") {
    const r = await db.query<{ category: string | null; stage: string | null; agent_blocks: unknown }>(
      `SELECT category, stage, agent_blocks FROM ork_claims WHERE id = $1::uuid`,
      [claim.id],
    );
    const row = r.rows[0];
    if (!row) return false;
    if (claimCategoryVisibleToExpert(row.category, actor.expertCategories)) return true;
    if (!actorIncludesFactoryClaims(actor)) return false;
    const fr = await db.query(
      `SELECT 1 FROM ork_claims c WHERE c.id = $1::uuid
         AND (c.stage LIKE 'F%' OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%')
              OR c.agent_blocks @> '[{"agent":"factory"}]'::jsonb)`,
      [claim.id],
    );
    return (fr.rowCount ?? 0) > 0;
  }
  if (!actor.isOrkParticipant) {
    const open = await db.query(
      `SELECT 1 FROM ork_claims c WHERE c.id = $1::uuid AND (
        ${userHasOpenApprovalOnClaimSql("c.id", 2)} OR ${userHasOpenAgentQuestionOnClaimSql("c.id", 2)}
      )`,
      [claim.id, actor.userId],
    );
    return (open.rowCount ?? 0) > 0;
  }
  const appr = await db.query(
    `SELECT 1 FROM ork_approval_approvers aa JOIN ork_approvals a ON a.id = aa.approval_id
      WHERE a.claim_id = $1::uuid AND (
        aa.user_id = $2::uuid OR EXISTS (
          SELECT 1 FROM user_work_settings ws
          WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $2::uuid
        )
      )`,
    [claim.id, actor.userId],
  );
  if ((appr.rowCount ?? 0) > 0) return true;
  if (claim.lk_client_guid) {
    return userCanAccessClientGuid(db, actor.userId, actor.lkRole as never, claim.lk_client_guid);
  }
  return false;
}

export async function canCommentOnClaim(
  db: Db,
  actor: OrkActor,
  claim: { id: string; lk_client_guid: string | null; manager_b24_id: string | null },
): Promise<boolean> {
  if (actor.isOrkParticipant) {
    return canViewClaim(db, actor, claim);
  }
  const open = await db.query(
    `SELECT 1 FROM ork_claims c WHERE c.id = $1::uuid AND (
      ${userHasOpenApprovalOnClaimSql("c.id", 2)} OR ${userHasOpenAgentQuestionOnClaimSql("c.id", 2)}
    )`,
    [claim.id, actor.userId],
  );
  return (open.rowCount ?? 0) > 0;
}

export { buildClaimVisibilitySql };