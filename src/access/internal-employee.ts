import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { hashPassword, validatePasswordInput } from "../auth/password";
import { normalizeEmail } from "../validation/email";
import { normalizeFullName } from "../validation/profile";
import { isInternalLkRole, USER_ROLES, type UserRole } from "../shared/user";
import { parseRequiredB24Field } from "../users/b24-user-id-service";
import { rethrowOnB24UniqueViolation, setUserB24UserId, syncOrkProfileB24 } from "../users/b24-user-id-service";
import { onAccessInviteResolved } from "../admin-tasks/hooks";
import { AccessServiceError, withTransaction } from "./db";

const INVITE_DAYS = 14;

function invitePepper(): string {
  const value = process.env.USER_INVITE_TOKEN_PEPPER?.trim() || process.env.TT_OTP_PEPPER?.trim();
  if (!value) {
    throw new Error("USER_INVITE_TOKEN_PEPPER or TT_OTP_PEPPER is required for employee invites.");
  }
  return value;
}

export function mintEmployeeInviteToken(userId: string): string {
  const exp = Date.now() + INVITE_DAYS * 86_400_000;
  const payload = `${userId}.${exp}`;
  const sig = createHmac("sha256", invitePepper()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyEmployeeInviteToken(token: string): { userId: string } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [userId, expRaw, sig] = parts;
  if (!userId || !expRaw || !sig) return null;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= Date.now()) return null;
  const payload = `${userId}.${expRaw}`;
  const expected = createHmac("sha256", invitePepper()).update(payload).digest("base64url");
  try {
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  return { userId };
}

export type CreateInternalEmployeeInput = {
  actorUserId: string;
  email: string;
  fullName: string;
  role: UserRole;
  b24UserId: number;
  mode: "active" | "invite";
  temporaryPassword?: string;
};

export async function createInternalEmployee(input: CreateInternalEmployeeInput) {
  const email = normalizeEmail(input.email);
  const fullName = normalizeFullName(input.fullName);
  if (!email) throw new AccessServiceError("Укажите корректный email.", "VALIDATION");
  if (!fullName) throw new AccessServiceError("Укажите корректное ФИО.", "VALIDATION");
  if (!isInternalLkRole(input.role)) throw new AccessServiceError("Недопустимая роль сотрудника.", "VALIDATION");

  return withTransaction(async (client) => {
    await assertAdmin(client, input.actorUserId);
    const dup = await client.query("SELECT 1 FROM users WHERE LOWER(BTRIM(email))=$1", [email]);
    if (dup.rowCount) throw new AccessServiceError("Пользователь с таким email уже существует.", "CONFLICT");

    const tempPassword = input.temporaryPassword ?? randomBytes(18).toString("base64url");
    const passwordCheck = validatePasswordInput(tempPassword);
    if (!passwordCheck.ok) throw new AccessServiceError(passwordCheck.message, "VALIDATION");
    const passwordHash = await hashPassword(tempPassword);
    const status = input.mode === "invite" ? "invited" : "active";
    try {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, role, status, password_must_change, b24_user_id)
         VALUES ($1,$2,$3,$4,$5,TRUE,$6) RETURNING id::text`,
        [email, passwordHash, fullName, input.role, status, input.b24UserId],
      );
      const userId = inserted.rows[0]!.id;
      await syncOrkProfileB24(client, userId, input.b24UserId);
      const inviteToken = input.mode === "invite" ? mintEmployeeInviteToken(userId) : null;
      return { userId, email, inviteToken, temporaryPassword: input.mode === "active" ? tempPassword : undefined };
    } catch (error) {
      rethrowOnB24UniqueViolation(error);
    }
  });
}

export async function acceptEmployeeInvite(input: {
  token: string;
  password: string;
  b24UserId: unknown;
}) {
  const verified = verifyEmployeeInviteToken(input.token);
  if (!verified) throw new AccessServiceError("Ссылка приглашения недействительна или истекла.", "VALIDATION");
  const passwordCheck = validatePasswordInput(input.password);
  if (!passwordCheck.ok) throw new AccessServiceError(passwordCheck.message, "VALIDATION");
  const b24 = parseRequiredB24Field(input.b24UserId);
  const passwordHash = await hashPassword(input.password);

  return withTransaction(async (client) => {
    const row = await client.query<{ role: string; status: string; b24_user_id: string | null }>(
      `SELECT role, status, b24_user_id::text FROM users WHERE id=$1::uuid FOR UPDATE`,
      [verified.userId],
    );
    const user = row.rows[0];
    if (!user || user.status !== "invited") {
      throw new AccessServiceError("Приглашение уже использовано или недоступно.", "CONFLICT");
    }
    if (!isInternalLkRole(user.role)) {
      throw new AccessServiceError("Регистрация недоступна для этой учётной записи.", "FORBIDDEN");
    }
    try {
      await client.query(
        `UPDATE users SET password_hash=$2, status='active', password_must_change=FALSE,
          b24_user_id=COALESCE(b24_user_id, $3), updated_at=NOW()
         WHERE id=$1::uuid`,
        [verified.userId, passwordHash, b24],
      );
    } catch (error) {
      rethrowOnB24UniqueViolation(error);
    }
    await syncOrkProfileB24(client, verified.userId, b24);
    await onAccessInviteResolved(client, verified.userId);
    return { userId: verified.userId };
  });
}

async function assertAdmin(client: PoolClient, actorUserId: string): Promise<void> {
  const r = await client.query<{ role: string; status: string }>(
    "SELECT role, status FROM users WHERE id=$1::uuid",
    [actorUserId],
  );
  if (r.rows[0]?.role !== "admin" || r.rows[0]?.status !== "active") {
    throw new AccessServiceError("Требуется активный администратор.", "FORBIDDEN");
  }
}

export async function listInternalEmployees(missingB24Only: boolean) {
  const roles = USER_ROLES as unknown as string[];
  const { query } = await import("../db/pool");
  const r = await query<{
    id: string;
    email: string;
    full_name: string;
    role: string;
    status: string;
    b24_user_id: string | null;
  }>(
    `SELECT id::text, email, full_name, role, status, b24_user_id::text
       FROM users
      WHERE role = ANY($1::text[])
        AND ($2::boolean IS NOT TRUE OR b24_user_id IS NULL)
      ORDER BY full_name, email`,
    [roles, missingB24Only],
  );
  return r.rows.map((row) => ({
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    role: row.role,
    status: row.status,
    b24UserId: row.b24_user_id ? Number(row.b24_user_id) : null,
    missingB24: row.b24_user_id === null,
  }));
}

export async function adminSetEmployeeB24(actorUserId: string, targetUserId: string, rawB24: unknown) {
  const b24 = parseRequiredB24Field(rawB24);
  return withTransaction(async (client) => {
    await assertAdmin(client, actorUserId);
    const user = await client.query<{ role: string }>("SELECT role FROM users WHERE id=$1::uuid", [targetUserId]);
    if (!user.rowCount || !isInternalLkRole(user.rows[0]!.role)) {
      throw new AccessServiceError("Пользователь не найден.", "NOT_FOUND");
    }
    await setUserB24UserId(client, { userId: targetUserId, b24UserId: b24 });
    await syncOrkProfileB24(client, targetUserId, b24);
    return { ok: true };
  });
}

export function parseCreateEmployeeBody(raw: unknown): Omit<CreateInternalEmployeeInput, "actorUserId"> {
  const body = (raw ?? {}) as Record<string, unknown>;
  const role = typeof body.role === "string" ? body.role : "";
  if (!(USER_ROLES as readonly string[]).includes(role)) {
    throw new AccessServiceError("Укажите роль сотрудника.", "VALIDATION");
  }
  return {
    email: String(body.email ?? ""),
    fullName: String(body.fullName ?? body.full_name ?? ""),
    role: role as UserRole,
    b24UserId: parseRequiredB24Field(body.b24UserId ?? body.b24_user_id),
    mode: body.mode === "invite" ? "invite" : "active",
    temporaryPassword: typeof body.temporaryPassword === "string" ? body.temporaryPassword : undefined,
  };
}