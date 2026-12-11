import type { Pool, PoolClient } from "pg";
import { loadAccessContext } from "../access/context";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";
import type { UserRole } from "../shared/user";
import type { OrkRole } from "./format";
import { actorIncludesFactoryClaims, expertClaimVisibilitySql } from "./expert-scope";

export type OrkScope = "all" | "factory" | "expert" | "manager" | "none";

export type OrkActor = {
  userId: string;
  fullName: string;
  lkRole: string;
  orkRole: OrkRole | null;
  isAdmin: boolean;
  canConfigure: boolean;
  b24UserId: number | null;
  maxLinked: boolean;
  expertCategories: string[];
  factoryCoordinator: boolean;
  scope: OrkScope;
  hasOrkAccess: boolean;
};

const FULL_VIEW: ReadonlySet<string> = new Set(["ork_head", "sales_head", "ork_executor", "ork_admin"]);

export async function loadOrkActor(db: Pool | PoolClient, userId: string): Promise<OrkActor | null> {
  const result = await db.query<{
    id: string; full_name: string; role: string; status: string;
    ork_role: OrkRole | null; effective_b24_user_id: string | null; max_user_id: string | null; active: boolean | null;
    expert_categories: string[] | null; factory_coordinator: boolean | null;
  }>(
    `SELECT u.id::text, u.full_name, u.role, u.status, p.ork_role,
            ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id, p.max_user_id::text, p.active,
            p.expert_categories, p.factory_coordinator
       FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id
      WHERE u.id = $1::uuid`,
    [userId],
  );
  const row = result.rows[0];
  if (!row || row.status !== "active") return null;
  const orkRole = row.active ? row.ork_role : null;
  const isAdmin = row.role === "admin" || orkRole === "ork_admin";
  let scope: OrkScope = "none";
  const expertCategories = row.expert_categories ?? [];
  const factoryCoordinator = Boolean(row.factory_coordinator);
  if (isAdmin || (orkRole && FULL_VIEW.has(orkRole))) scope = "all";
  else if (orkRole === "factory_coordinator") scope = "factory";
  else if (orkRole === "project_expert") scope = "expert";
  const canConfigure = row.role === "admin" || row.role === "director" || row.role === "rop";
  const hasApprovals = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_approval_approvers aa WHERE aa.user_id = $1::uuid`,
    [userId],
  );
  const hasPendingApprovals = Number(hasApprovals.rows[0]?.n ?? 0) > 0;
  const ctx = await loadAccessContext(userId, row.role as UserRole);
  const zoneBrowse =
  ["manager", "regional_manager", "rop"].includes(row.role) && ctx.hasScopedClientAccess && !ctx.explicitlyDeniedAll;
  const hasOrkProfile = Boolean(row.active && row.ork_role);
  const hasOrkAccess =
    scope !== "none" || hasPendingApprovals || canConfigure || hasOrkProfile || zoneBrowse;
  return {
    userId: row.id,
    fullName: row.full_name,
    lkRole: row.role,
    orkRole,
    isAdmin,
    canConfigure,
    b24UserId: row.effective_b24_user_id ? Number(row.effective_b24_user_id) : null,
    maxLinked: Boolean(row.max_user_id),
    expertCategories,
    factoryCoordinator,
    scope: orkRole === "client_manager" ? "none" : scope,
    hasOrkAccess,
  };
}

/** SQL predicate restricting ork_claims rows (alias `c`) to the actor's scope. */
export function claimScopeSql(actor: OrkActor, nextParam: number): { sql: string; params: unknown[] } {
  if (actor.scope === "all") return { sql: "TRUE", params: [] };
  if (actor.scope === "manager") return { sql: "FALSE", params: [] };
  if (actor.scope === "factory") {
    return {
      sql: `(c.stage LIKE 'F%' OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%')
             OR c.agent_blocks @> '[{"agent":"factory"}]'::jsonb)`,
      params: [],
    };
  }
  if (actor.scope === "expert") {
    return {
      sql: expertClaimVisibilitySql(nextParam, actorIncludesFactoryClaims(actor)),
      params: [actor.expertCategories],
    };
  }
  return { sql: "FALSE", params: [] };
}

/** Client phone and INN are shown only to full-view roles. */
export function canSeeClientContacts(actor: OrkActor): boolean {
  return actor.scope === "all" || actor.scope === "manager";
}

/** Full ORK claim card (ход работы, обращение); managers see only published summary unless they are approvers. */
export function hasOrkClaimTeamView(actor: OrkActor): boolean {
  return actor.scope === "all" || actor.scope === "factory" || actor.scope === "expert" || actor.canConfigure;
}
