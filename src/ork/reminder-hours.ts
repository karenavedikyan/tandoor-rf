/** Fixed ORK overdue reminder window: 09:00–22:00 Europe/Moscow (owner decision 2026-12-23). */

export const ORK_REMINDER_WORK_START = "09:00";
export const ORK_REMINDER_WORK_END = "22:00";
export const ORK_OVERDUE_REMINDER_INTERVAL_MS = 2 * 60 * 60 * 1000;
export const ORK_PRE_DUE_LEAD_MS = 60 * 60 * 1000;

type MskParts = { year: number; month: number; day: number; hour: number; minute: number };

export function mskParts(date: Date): MskParts {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function parseHm(s: string): number {
  const [h, m] = s.split(":").map(Number);
  return h! * 60 + m!;
}

export function isWithinOrkReminderHours(now: Date): boolean {
  const n = mskParts(now);
  const cur = n.hour * 60 + n.minute;
  return cur >= parseHm(ORK_REMINDER_WORK_START) && cur < parseHm(ORK_REMINDER_WORK_END);
}

/** True when another overdue reminder may be sent (2h cadence, only checked inside work hours). */
export function overdueReminderDue(lastRemindedAt: Date | null, now: Date): boolean {
  if (!isWithinOrkReminderHours(now)) return false;
  if (!lastRemindedAt) return true;
  return now.getTime() - lastRemindedAt.getTime() >= ORK_OVERDUE_REMINDER_INTERVAL_MS;
}