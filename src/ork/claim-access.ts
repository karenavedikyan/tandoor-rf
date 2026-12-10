import type { Pool, PoolClient } from "pg";
import { loadAccessContext } from "../access/context";
import type { UserRole } from "../shared/user";
import type { OrkActor } from "./access";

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
  const hasPending = Number(pending.rows[0]?.n ?? 0) > 0;
  const orkTeam = Boolean(orkRole && ORK_FULL_ROLES.has(orkRole)) || lkRole === "admin";
  const canEnter = orkTeam || hasPending || canSettings || orkRole === "factory_coordinator";
  const sections = ["ork"];
  if (orkTeam || canSettings) sections.push("ork");
  return { canEnter, canSettings, canSeeAgents: orkTeam || canSettings, sections: ["ork"] };
}

export function claimVisibilitySql(actor: OrkActor, startParam: number): { sql: string; params: unknown[] } {
  if (actor.scope === "all" || actor.isAdmin) {
    return { sql: "TRUE", params: [] };
  }
  if (actor.scope === "factory") {
    return {
      sql: `(c.stage LIKE 'F%' OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%')
             OR c.agent_blocks @> '[{"agent":"factory"}]'::jsonb)`,
      params: [],
    };
  }
  const p = startParam;
  return {
    sql: `(
      EXISTS (
        SELECT 1 FROM ork_approval_approvers aa
        JOIN ork_approvals a ON a.id = aa.approval_id
        WHERE a.claim_id = c.id AND aa.user_id = $${p}::uuid
      )
    )`,
    params: [actor.userId],
  };
}

export async function canViewClaim(
  db: Db,
  actor: OrkActor,
  claim: { id: string; lk_client_guid: string | null; manager_b24_id: string | null },
): Promise<boolean> {
  if (actor.scope === "all" || actor.isAdmin) return true;
  if (actor.scope === "factory") {
    const r = await db.query(
      `SELECT 1 FROM ork_claims c WHERE c.id = $1::uuid
         AND (c.stage LIKE 'F%' OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%'))`,
      [claim.id],
    );
    return (r.rowCount ?? 0) > 0;
  }
  const appr = await db.query(
    `SELECT 1 FROM ork_approval_approvers aa JOIN ork_approvals a ON a.id = aa.approval_id
      WHERE a.claim_id = $1::uuid AND aa.user_id = $2::uuid`,
    [claim.id, actor.userId],
  );
  if ((appr.rowCount ?? 0) > 0) return true;
  if (actor.orkRole === "client_manager") return false;
  if (claim.lk_client_guid) {
    const ctx = await loadAccessContext(actor.userId, actor.lkRole as UserRole);
    if (ctx.fullClientBase) return true;
    if (ctx.employeeId) {
      const r = await db.query(
        `SELECT 1 FROM onec_v3_legal_entities le WHERE le.guid_client = $1::uuid
           AND (
             NULLIF(TRIM(le.managers->>'guidManager'), '')::uuid = $2::uuid
             OR NULLIF(TRIM(le.managers->>'guidRegionalManager'), '')::uuid = $2::uuid
           )`,
        [claim.lk_client_guid, ctx.employeeId],
      );
      if ((r.rowCount ?? 0) > 0) return true;
    }
  }
  return false;
}