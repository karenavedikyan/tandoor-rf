import type { OrkActor } from "./access";

export function canActOnClaimIntake(
  actor: OrkActor,
  claim: { responsible_user_id: string | null; closed_at: Date | null; archived_at?: Date | null; deleted_at?: Date | null },
): boolean {
  if (claim.closed_at || claim.archived_at || claim.deleted_at) return false;
  if (actor.isAdmin) return true;
  if (actor.orkRoles.includes("ork_head") || actor.orkRoles.includes("ork_executor")) return true;
  if (claim.responsible_user_id && claim.responsible_user_id === actor.userId) return true;
  return false;
}