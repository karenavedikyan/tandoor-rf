import type { OrkRole } from "./format";

/** LK/API role codes used in approval rules and agent payloads (ТЗ 2.1). */
export type LkApproverRoleCode =
  | "ork_specialist"
  | "rop"
  | "director"
  | "regional_manager"
  | "manager"
  | "logistic";

const ORK_PROFILE_TO_LK: Partial<Record<OrkRole, LkApproverRoleCode>> = {
  ork_head: "ork_specialist",
  ork_executor: "ork_specialist",
  sales_head: "rop",
  factory_coordinator: "logistic",
  client_manager: "manager",
};

const USER_ROLE_TO_LK: Record<string, LkApproverRoleCode> = {
  director: "director",
  regional_manager: "regional_manager",
  manager: "manager",
  logistic: "logistic",
  rop: "rop",
};

export function lkRoleFromOrkProfile(orkRole: string | null, userRole: string): LkApproverRoleCode | null {
  if (orkRole && ORK_PROFILE_TO_LK[orkRole as OrkRole]) return ORK_PROFILE_TO_LK[orkRole as OrkRole]!;
  return USER_ROLE_TO_LK[userRole] ?? null;
}

/** Role string for agent API from stored approver ork_role + users.role fallback. */
export function apiApproverRole(orkRole: string | null, userRole: string): string {
  return lkRoleFromOrkProfile(orkRole, userRole) ?? orkRole ?? userRole;
}