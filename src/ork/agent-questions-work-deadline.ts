import { isWithinWorkHours, nextWorkStartAt } from "./work-settings";

/** Deadline after N minutes of addressee work time (MSK work window). */
export function addWorkMinutes(from: Date, minutes: number, workStart: string, workEnd: string): Date {
  let cursor = new Date(from.getTime());
  let left = minutes;
  let guard = 0;
  while (left > 0 && guard < 60 * 24 * 14) {
    guard += 1;
    if (!isWithinWorkHours(cursor, workStart, workEnd)) {
      cursor = nextWorkStartAt(cursor, workStart);
      continue;
    }
    const endMin = parseEnd(workEnd);
    const parts = msk(cursor);
    const curMin = parts.hour * 60 + parts.minute;
    const remainToday = Math.max(0, endMin - curMin);
    const step = Math.min(left, remainToday || left);
    if (step === 0) {
      cursor = nextWorkStartAt(cursor, workStart);
      continue;
    }
    cursor = new Date(cursor.getTime() + step * 60_000);
    left -= step;
  }
  return cursor;
}

function parseEnd(workEnd: string): number {
  const [h, m] = workEnd.split(":").map((x) => Number(x));
  return (h ?? 9) * 60 + (m ?? 0);
}

function msk(d: Date): { hour: number; minute: number } {
  const s = d.toLocaleString("en-US", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit", hour12: false });
  const [hh, mm] = s.split(":").map((x) => Number(x));
  return { hour: hh ?? 0, minute: mm ?? 0 };
}