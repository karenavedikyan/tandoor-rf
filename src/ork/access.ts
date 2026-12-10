import type { Pool, PoolClient } from "pg";
import type { OrkRole } from "./format";

export type OrkScope = "all" | "factory" | "manager" | "none";

export type OrkActor = {
  userId: string;
  fullName: string;
  lkRole: string;
  orkRole: OrkRole | null;
  isAdmin: boolean;
  b24UserId: number | null;
  maxLinked: boolean;
  scope: OrkScope;
};

const FULL_VIEW: ReadonlySet<string> = new Set(["ork_head", "sales_head", "ork_executor", "ork_admin"]);

export async function loadOrkActor(db: Pool | PoolClient, userId: string): Promise<OrkActor | null> {
  const result = await db.query<{
    id: string; full_name: string; role: string; status: string;
    ork_role: OrkRole | null; b24_user_id: string | null; max_user_id: string | null; active: boolean | null;
  }>(
    `SELECT u.id::text, u.full_name, u.role, u.status, p.ork_role, p.b24_user_id::text, p.max_user_id::text, p.active
       FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id
      WHERE u.id = $1::uuid`,
    [userId],
  );
  const row = result.rows[0];
  if (!row || row.status !== "active") return null;
  const orkRole = row.active ? row.ork_role : null;
  const isAdmin = row.role === "admin" || orkRole === "ork_admin";
  let scope: OrkScope = "none";
  if (isAdmin || (orkRole && FULL_VIEW.has(orkRole))) scope = "all";
  else if (orkRole === "factory_coordinator") scope = "factory";
  // A manager without a B24 id sees nothing: never widen access by omission.
  else if (orkRole === "client_manager" && row.b24_user_id) scope = "manager";
  return {
    userId: row.id,
    fullName: row.full_name,
    lkRole: row.role,
    orkRole,
    isAdmin,
    b24UserId: row.b24_user_id ? Number(row.b24_user_id) : null,
    maxLinked: Boolean(row.max_user_id),
    scope,
  };
}

/** SQL predicate restricting ork_claims rows (alias `c`) to the actor's scope. */
export function claimScopeSql(actor: OrkActor, nextParam: number): { sql: string; params: unknown[] } {
  if (actor.scope === "all") return { sql: "TRUE", params: [] };
  if (actor.scope === "manager") return { sql: `c.manager_b24_id = $${nextParam}::bigint`, params: [actor.b24UserId] };
  if (actor.scope === "factory") {
    return {
      sql: `(c.stage LIKE 'F%' OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%')
             OR c.agent_blocks @> '[{"agent":"factory"}]'::jsonb)`,
      params: [],
    };
  }
  return { sql: "FALSE", params: [] };
}

/** Client phone and INN are shown only to full-view roles. */
export function canSeeClientContacts(actor: OrkActor): boolean {
  return actor.scope === "all" || actor.scope === "manager";
}
