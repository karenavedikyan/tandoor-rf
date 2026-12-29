import type { Pool, PoolClient } from "pg";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";
import { ORK_ROLE_LABELS, type OrkRole } from "./format";

type Db = Pool | PoolClient;

export type ClaimSubtaskAssigneesApiBody = {
  agents: Array<{ agent_code: string; title: string }>;
  employees: Array<{ user_id: string; name: string; role: string }>;
};

function orkRoleLabel(orkRole: string | null): string {
  if (!orkRole) return "";
  return ORK_ROLE_LABELS[orkRole as OrkRole] ?? orkRole;
}

export async function listClaimSubtaskAssigneesForAgentApi(db: Db): Promise<ClaimSubtaskAssigneesApiBody> {
  const agentsR = await db.query<{ agent_code: string; title: string }>(
    `SELECT code AS agent_code, title
       FROM ork_agents
      WHERE section = 'ork' AND active AND b24_user_id IS NOT NULL AND b24_user_id > 0
      ORDER BY sort_order, code`,
  );

  const employeesR = await db.query<{ user_id: string; full_name: string; ork_role: string | null }>(
    `SELECT u.id::text AS user_id, u.full_name, p.ork_role
       FROM users u
       JOIN ork_profiles p ON p.user_id = u.id AND p.active
      WHERE u.status = 'active'
        AND ${EFFECTIVE_USER_B24_SQL} IS NOT NULL
        AND ${EFFECTIVE_USER_B24_SQL} > 0
      ORDER BY u.full_name`,
  );

  return {
    agents: agentsR.rows.map((r) => ({ agent_code: r.agent_code, title: r.title })),
    employees: employeesR.rows.map((r) => ({
      user_id: r.user_id,
      name: r.full_name,
      role: orkRoleLabel(r.ork_role),
    })),
  };
}