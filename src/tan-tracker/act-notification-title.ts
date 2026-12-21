import { isClosedTransferStatus } from "./types";

function moscowDayKey(ms: number): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(new Date(ms));
}

/** Returns LK act title when this party must act; null if they only observe the transfer. */
export function tanTrackerTransferActTitle(o: {
  dueAt?: number | null;
  status: string;
  pendingId?: string | null;
  holderId: string;
  actorPartyId: string | null;
}): string | null {
  if (!o.actorPartyId) return null;
  const closed = isClosedTransferStatus(o.status) || o.status === "obsolete";
  if (closed || o.status === "delivered") {
    if (o.holderId === o.actorPartyId && !o.pendingId && o.status === "delivered") return null;
    if (closed) return null;
  }
  const isMyTurn =
    o.pendingId === o.actorPartyId || (o.holderId === o.actorPartyId && !o.pendingId);
  if (!isMyTurn) return null;
  const dueAt = o.dueAt ?? null;
  const overdue =
    dueAt != null && !closed && o.status !== "delivered" && dueAt < Date.now();
  const dueToday = dueAt != null && moscowDayKey(dueAt) === moscowDayKey(Date.now());
  if (overdue) return "Просрочена передача";
  if (dueToday) return "Срок сегодня";
  if (o.pendingId === o.actorPartyId) return "Ожидает вашего получения";
  if (o.holderId === o.actorPartyId && !o.pendingId) return "Нужно передать дальше";
  return null;
}