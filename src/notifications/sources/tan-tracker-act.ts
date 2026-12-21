import type { Pool } from "pg";
import type { AccessContext } from "../../access/types";
import type { UserDto } from "../../shared/user";
import { buildTanTrackerBootstrap } from "../../tan-tracker/service";
import { isClosedTransferStatus } from "../../tan-tracker/types";
import { staffTransferLkDetailUrl } from "../../tan-tracker/staff-notification-route";
import { getAppOrigin } from "../../config";
import type { UnifiedNotificationRow } from "../types";
import { tanTrackerActId } from "../ids";

function moscowDayKey(ms: number): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(new Date(ms));
}

function transferTitle(o: {
  dueAt?: number | null;
  status: string;
  pendingId?: string | null;
  holderId: string;
  actorPartyId: string | null;
}): string | null {
  if (!o.actorPartyId) return null;
  const closed = o.status === "completed" || o.status === "obsolete";
  if (closed || o.status === "delivered") {
    if (o.holderId === o.actorPartyId && !o.pendingId && o.status === "delivered") return null;
    if (closed) return null;
  }
  const dueAt = o.dueAt ?? null;
  const overdue = dueAt != null && !closed && o.status !== "delivered" && dueAt < Date.now();
  const dueToday = dueAt != null && moscowDayKey(dueAt) === moscowDayKey(Date.now());
  if (overdue) return "Просрочена передача";
  if (dueToday) return "Срок сегодня";
  if (o.pendingId === o.actorPartyId) return "Ожидает вашего получения";
  if (o.holderId === o.actorPartyId && !o.pendingId) return "Нужно передать дальше";
  return null;
}

export async function listTanTrackerActItems(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<UnifiedNotificationRow[]> {
  void pool;
  const boot = await buildTanTrackerBootstrap(authUser, access);
  if (!boot.actorPartyId || boot.previewReadOnly) return [];
  const origin = getAppOrigin() ?? "";
  const actor = boot.actorPartyId;
  const rows: UnifiedNotificationRow[] = [];
  for (const o of boot.orders) {
    if (o.generalArchived) continue;
    const title = transferTitle({
      dueAt: o.dueAt ?? null,
      status: isClosedTransferStatus(o.status) ? o.status : o.status,
      pendingId: o.pendingId ?? null,
      holderId: o.holderId,
      actorPartyId: actor,
    });
    if (!title) continue;
    const href = origin ? staffTransferLkDetailUrl(origin, o.id) : `/tan-tracker#?tt_screen=detail&tt_id=${encodeURIComponent(o.id)}`;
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