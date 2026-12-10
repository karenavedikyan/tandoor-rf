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

async function activeDirectors(db: Db): Promise<string[]> {
  const r = await db.query<{ id: string }>(
    `SELECT u.id::text FROM users u WHERE u.status = 'active' AND u.role = 'director' ORDER BY u.created_at`,
  );
  return r.rows.map((row) => row.id);
}

async function deputyEligible(db: Db, deputyUserId: string): Promise<boolean> {
  const u = await db.query<{ status: string; absent: boolean; deputy_user_id: string | null }>(
    `SELECT u.status, COALESCE(ws.absent, FALSE) AS absent, ws.deputy_user_id::text
       FROM users u LEFT JOIN user_work_settings ws ON ws.user_id = u.id
      WHERE u.id = $1::uuid`,
    [deputyUserId],
  );
  const row = u.rows[0];
  return Boolean(row && row.status === "active" && !row.absent);
}

/** Who receives messenger notifications for this approver's requests. */
export async function effectiveNotifyUserId(db: Db, approverUserId: string): Promise<string> {
  const settings = await loadUserWorkSettings(db, approverUserId);
  if (settings.absent && settings.deputyUserId) {
    if (await deputyEligible(db, settings.deputyUserId)) return settings.deputyUserId;
    const directors = await activeDirectors(db);
    if (directors[0]) return directors[0];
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

type MskParts = { year: number; month: number; day: number; hour: number; minute: number };

function mskParts(date: Date): MskParts {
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

function mskToUtc(parts: MskParts): Date {
  const guess = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute));
  const offset = mskParts(guess);
  const deltaMin =
    (parts.hour * 60 + parts.minute) -
    (offset.hour * 60 + offset.minute) +
    (parts.day - offset.day) * 24 * 60 +
    (parts.month - offset.month) * 31 * 24 * 60;
  return new Date(guess.getTime() + deltaMin * 60_000);
}

function parseHm(s: string): number {
  const [h, m] = s.split(":").map(Number);
  return h! * 60 + m!;
}

/** Start of nearest working-hours window at or after `now` (MSK, same schedule every day). */
export function nextWorkStartAt(now: Date, workStart: string): Date {
  const n = mskParts(now);
  const startMin = parseHm(workStart);
  const nowMin = n.hour * 60 + n.minute;
  const dayOffset = nowMin < startMin ? 0 : 1;
  const target = { ...n, hour: Math.floor(startMin / 60), minute: startMin % 60 };
  if (dayOffset) {
    const base = mskToUtc({ ...n, hour: 12, minute: 0 });
    const tomorrow = new Date(base.getTime() + 24 * 60 * 60_000);
    const t = mskParts(tomorrow);
    return mskToUtc({ year: t.year, month: t.month, day: t.day, hour: target.hour, minute: target.minute });
  }
  return mskToUtc(target);
}

export function isWithinWorkHours(now: Date, workStart: string, workEnd: string): boolean {
  const n = mskParts(now);
  const cur = n.hour * 60 + n.minute;
  const start = parseHm(workStart);
  const end = parseHm(workEnd);
  return cur >= start && cur < end;
}

/** Urgent if overdue or due before the next work-start boundary. */
export function isUrgentApproval(dueAt: Date | null, now: Date, workStart: string, workEnd: string): boolean {
  if (!dueAt) return false;
  if (dueAt.getTime() <= now.getTime()) return true;
  const nextStart = isWithinWorkHours(now, workStart, workEnd)
    ? mskToUtc({ ...mskParts(now), hour: Math.floor(parseHm(workStart) / 60), minute: parseHm(workStart) % 60 })
    : nextWorkStartAt(now, workStart);
  return dueAt.getTime() < nextStart.getTime();
}

export function nextWorkStartDelaySeconds(now: Date, workStart: string): number {
  const next = nextWorkStartAt(now, workStart);
  return Math.max(60, Math.ceil((next.getTime() - now.getTime()) / 1000));
}