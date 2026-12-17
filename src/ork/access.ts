import type { Pool, PoolClient } from "pg";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";
import { COUNT_OPEN_APPROVALS_FOR_USER_SQL } from "./pending-approval-sql";
import type { OrkRole } from "./format";
import { actorHasExpertCategoryScope, actorIncludesFactoryClaims, expertClaimVisibilitySql } from "./expert-scope";
import {
  actorHasFullOrkView,
  actorHasFactoryCoordinatorRole,
  actorIsProjectExpert,
  normalizeOrkRoles,
} from "./profile-roles";

export type OrkScope = "all" | "factory" | "expert" | "combined" | "manager" | "none";

export type OrkActor = {
  userId: string;
  fullName: string;
  lkRole: string;
  orkRole: OrkRole | null;
  orkRoles: OrkRole[];
  isAdmin: boolean;
  canConfigure: boolean;
  canManageExpertProfiles: boolean;
  canEditApprovalSettings: boolean;
  canEditStageSettings: boolean;
  canEditTechnicalSettings: boolean;
  b24UserId: number | null;
  maxLinked: boolean;
  expertCategories: string[];
  factoryCoordinator: boolean;
  scope: OrkScope;
  hasOrkAccess: boolean;
  isOrkParticipant: boolean;
  hasPendingApprovals: boolean;
};

const CLIENT_MANAGER_ROLE: OrkRole = "client_manager";

export async function loadOrkActor(db: Pool | PoolClient, userId: string): Promise<OrkActor | null> {
  const result = await db.query<{
    id: string; full_name: string; role: string; status: string;
    ork_role: OrkRole | null; ork_roles: string[] | null;
    effective_b24_user_id: string | null; max_user_id: string | null; active: boolean | null;
    expert_categories: string[] | null; factory_coordinator: boolean | null;
  }>(
    `SELECT u.id::text, u.full_name, u.role, u.status, p.ork_role, p.ork_roles,
            ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id, p.max_user_id::text, p.active,
            p.expert_categories, p.factory_coordinator
       FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id
      WHERE u.id = $1::uuid`,
    [userId],
  );
  const row = result.rows[0];
  if (!row || row.status !== "active") return null;
  const orkRole = row.active ? row.ork_role : null;
  const orkRoles = row.active ? normalizeOrkRoles(orkRole, row.ork_roles) : [];
  const isAdmin = row.role === "admin" || orkRoles.includes("ork_admin");
  const expertCategories = row.expert_categories ?? [];
  const factoryCoordinator = Boolean(row.factory_coordinator);
  const canConfigure = row.role === "admin" || row.role === "director" || row.role === "rop";
  const canManageExpertProfiles = row.role === "admin" || isAdmin || orkRoles.includes("ork_head");
  const canEditApprovalSettings = canConfigure || canManageExpertProfiles;
  const canEditStageSettings = row.role === "admin" || orkRoles.includes("ork_admin");
  const canEditTechnicalSettings = row.role === "admin" || canConfigure;

  let scope: OrkScope = "none";
  if (isAdmin || actorHasFullOrkView(orkRoles)) scope = "all";
  else {
    const expert = actorHasExpertCategoryScope({ orkRoles, expertCategories });
    const factory = actorHasFactoryCoordinatorRole(orkRoles) || (actorIsProjectExpert(orkRoles) && factoryCoordinator);
    if (expert && factory) scope = "combined";
    else if (factory) scope = "factory";
    else if (expert) scope = "expert";
  }

  const pendingRes = await db.query<{ n: string }>(COUNT_OPEN_APPROVALS_FOR_USER_SQL, [userId]);
  const hasPendingApprovals = Number(pendingRes.rows[0]?.n ?? 0) > 0;
  const hasOrkProfile = Boolean(row.active && (orkRole || orkRoles.length));
  const isOrkParticipant = row.role === "admin" || row.role === "director" || hasOrkProfile;
  const hasOrkAccess = isOrkParticipant || hasPendingApprovals;

  const effectiveScope = orkRoles.includes(CLIENT_MANAGER_ROLE) && !hasPendingApprovals && scope !== "all"
    ? "none"
    : scope;

  return {
    userId: row.id,
    fullName: row.full_name,
    lkRole: row.role,
    orkRole,
    orkRoles,
    isAdmin,
    canConfigure,
    canManageExpertProfiles,
    canEditApprovalSettings,
    canEditStageSettings,
    canEditTechnicalSettings,
    b24UserId: row.effective_b24_user_id ? Number(row.effective_b24_user_id) : null,
    maxLinked: Boolean(row.max_user_id),
    expertCategories,
    factoryCoordinator,
    scope: effectiveScope,
    hasOrkAccess,
    isOrkParticipant,
    hasPendingApprovals,
  };
}

/** Список рекламаций в ЛК: роли ОРК по scope или администратор/директор ЛК. */
export function canListOrkClaims(actor: OrkActor): boolean {
  if (actor.lkRole === "admin" || actor.lkRole === "director") return true;
  return (
    actor.scope === "all"
    || actor.scope === "factory"
    || actor.scope === "expert"
    || actor.scope === "combined"
  );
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
  if (actor.scope === "expert" || actor.scope === "combined") {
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
  return actor.scope === "all" || actor.scope === "factory" || actor.scope === "expert" || actor.scope === "combined" || actor.canConfigure;
}

/** Право менять этап, сумму и настройки согласований (не от категории эксперта). */
export function canEditOrkClaimSettings(actor: OrkActor): boolean {
  return actor.scope === "all" || actor.canConfigure;
}

/** Путь согласования в карточке рекламации: администратор, директор, руководитель ОРК. */
export function canEditClaimApprovalRoute(actor: OrkActor): boolean {
  if (actor.lkRole === "admin" || actor.lkRole === "director") return true;
  return actor.orkRoles.includes("ork_head");
}

export function canViewClaimApprovalRoute(actor: OrkActor): boolean {
  return hasOrkClaimTeamView(actor);
}

/** Создание рекламации вручную в ЛК. */
export function canCreateOrkClaim(actor: OrkActor): boolean {
  if (actor.lkRole === "admin") return true;
  return actor.orkRoles.some((r) => r === "ork_head" || r === "ork_executor" || r === "ork_admin");
}

/** Дашборд рекламаций: руководитель ОРК и администратор (ЛК или раздела). */
export function canSeeOrkDashboard(actor: OrkActor): boolean {
  if (actor.lkRole === "admin" || actor.lkRole === "director") return true;
  return actor.orkRoles.includes("ork_head") || actor.orkRoles.includes("ork_admin");
}

const ORK_MEMBER_ONLY_MESSAGE =
  "Недоступно для вашей роли. Раздел «ОРК» видят сотрудники ОРК, администратор и директор.";

export function orkMemberOnlyMessage(): string {
  return ORK_MEMBER_ONLY_MESSAGE;
}