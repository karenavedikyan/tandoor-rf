import type { Pool, PoolClient } from "pg";
import { loadAccessContext } from "../access/context";
import { v3EntityAssignmentScope } from "../clients/v3/access-scope";
import type { UserRole } from "../shared/user";
import type { OrkActor } from "./access";
import { actorIncludesFactoryClaims, expertClaimVisibilitySql } from "./expert-scope";

type Db = Pool | PoolClient;

function offsetSqlParams(clause: string, offset: number): string {
  if (offset === 0) return clause;
  return clause.replace(/\$(\d+)/g, (_m, index) => `$${Number(index) + offset}`);
}

/** Whether the user may see this LK client under the same rules as the «Клиенты» section. */
export async function userCanAccessClientGuid(
  db: Db,
  userId: string,
  lkRole: UserRole,
  clientGuid: string | null,
): Promise<boolean> {
  if (!clientGuid) return false;
  const ctx = await loadAccessContext(userId, lkRole);
  if (ctx.fullClientBase) return true;
  const scope = v3EntityAssignmentScope(ctx, "le", "legal");
  const params = [clientGuid, ...scope.params];
  const clause = offsetSqlParams(scope.clause, 1);
  const r = await db.query(
    `SELECT 1 FROM onec_v3_legal_entities le WHERE le.guid_client = $1::uuid AND (${clause}) LIMIT 1`,
    params,
  );
  return (r.rowCount ?? 0) > 0;
}

export async function buildClaimVisibilitySql(
  db: Db,
  actor: OrkActor,
  startParam: number,
): Promise<{ sql: string; params: unknown[] }> {
  if (actor.scope === "all" || actor.isAdmin) {
    return { sql: "TRUE", params: [] };
  }
  if (actor.scope === "factory") {
    return {
      sql: `(c.stage LIKE 'F%' OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%'))`,
      params: [],
    };
  }
  if (actor.scope === "expert" || actor.scope === "combined") {
    return {
      sql: expertClaimVisibilitySql(startParam, actorIncludesFactoryClaims(actor)),
      params: [actor.expertCategories],
    };
  }
  const ctx = await loadAccessContext(actor.userId, actor.lkRole as UserRole);
  if (ctx.fullClientBase) return { sql: "TRUE", params: [] };

  const p = startParam;
  const parts = [
    `EXISTS (
      SELECT 1 FROM ork_approval_approvers aa
      JOIN ork_approvals a ON a.id = aa.approval_id
      WHERE a.claim_id = c.id AND (
        aa.user_id = $${p}::uuid OR EXISTS (
          SELECT 1 FROM user_work_settings ws
          WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $${p}::uuid
        )
      )
    )`,
  ];
  const params: unknown[] = [actor.userId];

  if (ctx.hasScopedClientAccess && ctx.employeeId && !ctx.explicitlyDeniedAll) {
    const scope = v3EntityAssignmentScope(ctx, "le", "legal");
    const base = params.length;
    params.push(...scope.params);
    const scopeClause = offsetSqlParams(scope.clause, base);
    parts.push(`(c.lk_client_guid IS NOT NULL AND EXISTS (
      SELECT 1 FROM onec_v3_legal_entities le
      WHERE le.guid_client = c.lk_client_guid AND (${scopeClause})
    ))`);
  }

  return { sql: `(${parts.join(" OR ")})`, params };
}