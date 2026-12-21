import type { Pool } from "pg";
import type { AccessContext } from "../../access/types";
import type { UserDto } from "../../shared/user";
import { buildTanTrackerBootstrap } from "../../tan-tracker/service";
import { tanTrackerTransferActTitle } from "../../tan-tracker/act-notification-title";
import type { UnifiedNotificationRow } from "../types";
import { tanTrackerActId } from "../ids";

export async function listTanTrackerActItems(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<UnifiedNotificationRow[]> {
  void pool;
  const boot = await buildTanTrackerBootstrap(authUser, access);
  if (!boot.actorPartyId || boot.previewReadOnly) return [];
  const actor = boot.actorPartyId;
  const rows: UnifiedNotificationRow[] = [];
  for (const o of boot.orders) {
    if (o.generalArchived) continue;
    const title = tanTrackerTransferActTitle({
      dueAt: o.dueAt ?? null,
      status: o.status,
      pendingId: o.pendingId ?? null,
      holderId: o.holderId,
      actorPartyId: actor,
    });
    if (!title) continue;
    const href = `/tan-tracker#?tt_screen=detail&tt_id=${encodeURIComponent(o.id)}`;
    rows.push({
      id: tanTrackerActId(o.id),
      source: "tan_tracker",
      kind: "transfer",
      title,
      subtitle: `Тан-трекер · «${o.item || "Передача"}»`,
      at: new Date(o.dueAt ?? o.createdAt ?? Date.now()).toISOString(),
      href,
      state: "act",
      done: false,
    });
  }
  return rows.slice(0, 100);
}

export async function countTanTrackerActItems(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<number> {
  return (await listTanTrackerActItems(pool, authUser, access)).length;
}