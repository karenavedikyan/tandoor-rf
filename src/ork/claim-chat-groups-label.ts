import type { OrkActor } from "./access";

export function humanRoleLabel(actor: OrkActor): string {
  if (actor.isAdmin) return "администратор";
  if (actor.orkRoles.includes("ork_head")) return "координатор";
  if (actor.orkRoles.includes("ork_executor")) return "исполнитель ОРК";
  return "ответственный";
}