import type { OrkRole } from "./format";
import { ORK_ROLES } from "./format";

const FULL_VIEW_ROLES = new Set<OrkRole>(["ork_head", "sales_head", "ork_executor", "ork_admin"]);

export function normalizeOrkRoles(primary: OrkRole | null, extra: string[] | null | undefined): OrkRole[] {
  const fromArray = (extra ?? []).filter((r): r is OrkRole => (ORK_ROLES as readonly string[]).includes(r));
  if (fromArray.length) return [...new Set(fromArray)];
  return primary ? [primary] : [];
}

export function hasOrkRole(roles: readonly OrkRole[], role: OrkRole): boolean {
  return roles.includes(role);
}

export function actorHasFullOrkView(roles: readonly OrkRole[]): boolean {
  return roles.some((r) => FULL_VIEW_ROLES.has(r));
}

export function actorIsProjectExpert(roles: readonly OrkRole[]): boolean {
  return hasOrkRole(roles, "project_expert");
}

export function actorHasFactoryCoordinatorRole(roles: readonly OrkRole[]): boolean {
  return hasOrkRole(roles, "factory_coordinator");
}

export function canManageOrkExpertDirectory(roles: readonly OrkRole[], lkRole: string, isAdmin: boolean): boolean {
  if (isAdmin || lkRole === "admin" || lkRole === "director") return true;
  return hasOrkRole(roles, "ork_head") || hasOrkRole(roles, "ork_admin");
}

export function canEditOrkTechnicalSettings(roles: readonly OrkRole[], lkRole: string, canConfigure: boolean): boolean {
  if (lkRole === "admin" || canConfigure) return true;
  return hasOrkRole(roles, "ork_admin") && lkRole === "admin";
}