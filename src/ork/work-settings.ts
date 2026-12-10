import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export type UserWorkSettings = {
  workStart: string;
  workEnd: string;
  deputyUserId: string | null;
  absent: boolean;
  urgentOutsideHours: boolean;
};

const DEFAULT: UserWorkSettings = {
  workStart: "09:00",
  workEnd: "18:00",
  deputyUserId: null,
  absent: false,
  urgentOutsideHours: true,
};

function normalizeTime(raw: string): string | null {
  const m = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min % 30 !== 0 || min < 0 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export async function loadUserWorkSettings(db: Db, userId: string): Promise<UserWorkSettings> {
  const r = await db.query<{
    work_start: string;
    work_end: string;
    deputy_user_id: string | null;
    absent: boolean;
    urgent_outside_hours: boolean;
  }>(
    `SELECT work_start::text, work_end::text, deputy_user_id::text, absent, urgent_outside_hours
       FROM user_work_settings WHERE user_id = $1::uuid`,
    [userId],
  );
  const row = r.rows[0];
  if (!row) return { ...DEFAULT };
  return {
    workStart: row.work_start.slice(0, 5),
    workEnd: row.work_end.slice(0, 5),
    deputyUserId: row.deputy_user_id,
    absent: row.absent,
    urgentOutsideHours: row.urgent_outside_hours,
  };
}

/** Effective messenger recipient when principal is absent with a deputy. */
export async function effectiveNotifyUserId(db: Db, approverUserId: string): Promise<string> {
  const settings = await loadUserWorkSettings(db, approverUserId);
  if (settings.absent && settings.deputyUserId) {
    const deputy = await db.query<{ status: string }>(
      "SELECT status FROM users WHERE id = $1::uuid",
      [settings.deputyUserId],
    );
    if (deputy.rows[0]?.status === "active") return settings.deputyUserId;
  }
  return approverUserId;
}

export async function patchUserWorkSettings(
  client: PoolClient,
  actorUserId: string,
  userId: string,
  patch: Partial<UserWorkSettings>,
): Promise<UserWorkSettings> {
  const before = await loadUserWorkSettings(client, userId);
  const next: UserWorkSettings = { ...before, ...patch };
  if (next.absent && !next.deputyUserId) {
    throw Object.assign(new Error("Выберите заместителя"), { http: 409 });
  }
  if (next.deputyUserId === userId) {
    throw Object.assign(new Error("Заместитель не может быть сам сотрудник"), { http: 409 });
  }
  if (next.deputyUserId) {
    const dep = await client.query("SELECT 1 FROM users WHERE id = $1::uuid AND status = 'active'", [next.deputyUserId]);
    if (!dep.rowCount) throw Object.assign(new Error("Выбранный заместитель недоступен"), { http: 409 });
  }
  const start = normalizeTime(next.workStart);
  const end = normalizeTime(next.workEnd);
  if (!start || !end || start >= end) {
    throw Object.assign(new Error("Укажите корректные рабочие часы"), { http: 400 });
  }
  await client.query(
    `INSERT INTO user_work_settings (user_id, work_start, work_end, deputy_user_id, absent, urgent_outside_hours, updated_at)
     VALUES ($1::uuid, $2::time, $3::time, $4::uuid, $5, $6, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       work_start = EXCLUDED.work_start,
       work_end = EXCLUDED.work_end,
       deputy_user_id = EXCLUDED.deputy_user_id,
       absent = EXCLUDED.absent,
       urgent_outside_hours = EXCLUDED.urgent_outside_hours,
       updated_at = NOW()`,
    [userId, start, end, next.deputyUserId, next.absent, next.urgentOutsideHours],
  );
  await client.query(
    `INSERT INTO user_work_settings_audit (user_id, actor_user_id, before, after)
     VALUES ($1::uuid, $2::uuid, $3::jsonb, $4::jsonb)`,
    [userId, actorUserId, JSON.stringify(before), JSON.stringify(next)],
  );
  return next;
}

/** LK timezone (Moscow) for working-hours gate. */
export function isWithinWorkHours(now: Date, workStart: string, workEnd: string): boolean {
  const fmt = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const parts = fmt.formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  const cur = hour * 60 + minute;
  const [sh, sm] = workStart.split(":").map(Number);
  const [eh, em] = workEnd.split(":").map(Number);
  const start = sh! * 60 + sm!;
  const end = eh! * 60 + em!;
  return cur >= start && cur < end;
}

export function isUrgentApproval(dueAt: Date | null, now: Date, workStart: string): boolean {
  if (!dueAt) return false;
  if (dueAt.getTime() <= now.getTime()) return true;
  const fmt = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const dueParts = Object.fromEntries(fmt.formatToParts(dueAt).map((p) => [p.type, p.value]));
  const nowParts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const dueDay = `${dueParts.year}-${dueParts.month}-${dueParts.day}`;
  const nowDay = `${nowParts.year}-${nowParts.month}-${nowParts.day}`;
  const [sh, sm] = workStart.split(":").map(Number);
  const workStartToday = new Date(dueAt);
  // Approximate: urgent if due before today's work start in MSK (same calendar day as now).
  if (dueDay === nowDay) {
    const dueMin = Number(dueParts.hour) * 60 + Number(dueParts.minute);
    return dueMin < sh! * 60 + sm!;
  }
  return dueAt.getTime() < now.getTime();
}

export function nextWorkStartDelaySeconds(now: Date, workStart: string): number {
  const fmt = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const [sh, sm] = workStart.split(":").map(Number);
  const curMin = Number(parts.hour) * 60 + Number(parts.minute);
  const startMin = sh! * 60 + sm!;
  let addDays = 0;
  if (curMin < startMin) addDays = 0;
  else addDays = 1;
  const target = new Date(now);
  target.setUTCDate(target.getUTCDate() + addDays);
  // Align to Moscow work_start (approximation via offset from formatted parts).
  const delayMin = addDays === 0 ? startMin - curMin : 24 * 60 - curMin + startMin;
  return Math.max(60, delayMin * 60);
}