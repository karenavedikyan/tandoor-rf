import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { hashPassword, validatePasswordInput } from "../auth/password";
import { normalizeEmail } from "../validation/email";
import { normalizeFullName } from "../validation/profile";
import { isInternalLkRole, USER_ROLES, type UserRole } from "../shared/user";
import { parseRequiredB24Field } from "../users/b24-user-id-service";
import { rethrowOnB24UniqueViolation, setUserB24UserId, syncOrkProfileB24 } from "../users/b24-user-id-service";
import { onAccessInviteResolved } from "../admin-tasks/hooks";
import { ORK_ROLE_LABELS, type OrkRole } from "../ork/format";
import { ACCESS_AUDIT_ACTIONS } from "./constants";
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
    if (dup.rowCount) {
      throw new AccessServiceError(
        "Сотрудник с такой почтой уже есть. Найдите его в списке и выдайте новый временный пароль.",
        "CONFLICT",
      );
    }

    const tempPassword = input.temporaryPassword ?? mintTemporaryPasswordPlain();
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
      await writeEmployeeAudit(client, {
        actorUserId: input.actorUserId,
        targetUserId: userId,
        action: ACCESS_AUDIT_ACTIONS.USER_CREATE,
        before: null,
        after: { email, fullName, role: input.role, status, b24UserId: input.b24UserId },
      });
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

function mintTemporaryPasswordPlain(): string {
  return randomBytes(18).toString("base64url");
}

async function writeEmployeeAudit(
  client: PoolClient,
  input: {
    actorUserId: string;
    targetUserId: string;
    action: string;
    before: unknown;
    after: unknown;
    basis?: string | null;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO access_audit_log (actor_user_id, action, entity_type, entity_id, before_json, after_json, basis)
     VALUES ($1::uuid, $2, 'user', $3::uuid, $4::jsonb, $5::jsonb, $6)`,
    [
      input.actorUserId,
      input.action,
      input.targetUserId,
      input.before ? JSON.stringify(input.before) : null,
      input.after ? JSON.stringify(input.after) : null,
      input.basis ?? null,
    ],
  );
}

async function revokeEmployeeSessionsAndRecoveries(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    `UPDATE password_recovery_challenges SET cancelled_at=NOW(), code_hash=NULL
     WHERE user_id=$1::uuid AND used_at IS NULL AND cancelled_at IS NULL`,
    [userId],
  );
  await client.query(
    `UPDATE sessions SET revoked_at=NOW() WHERE user_id=$1::uuid AND revoked_at IS NULL`,
    [userId],
  );
}

type LockedEmployee = {
  id: string;
  email: string;
  full_name: string;
  role: string;
  status: string;
  b24_user_id: string | null;
  password_must_change: boolean;
};

async function lockEmployeeForAdminMutation(
  client: PoolClient,
  actorUserId: string,
  targetUserId: string,
  options?: { allowDisabled?: boolean },
): Promise<LockedEmployee> {
  await assertAdmin(client, actorUserId);
  if (actorUserId === targetUserId) {
    throw new AccessServiceError("Нельзя выполнять это действие над своей учётной записью.", "FORBIDDEN");
  }
  const row = await client.query<LockedEmployee>(
    `SELECT id::text, email, full_name, role, status, b24_user_id::text, password_must_change
       FROM users WHERE id=$1::uuid FOR UPDATE`,
    [targetUserId],
  );
  const user = row.rows[0];
  if (!user || !isInternalLkRole(user.role)) {
    throw new AccessServiceError("Пользователь не найден.", "NOT_FOUND");
  }
  if (user.role === "admin") {
    throw new AccessServiceError("Аккаунт администратора нельзя изменять на этом экране.", "FORBIDDEN");
  }
  if (user.status === "disabled" && !options?.allowDisabled) {
    throw new AccessServiceError("Сначала включите сотрудника.", "CONFLICT");
  }
  return user;
}

async function assertRoleChangeAllowed(
  client: PoolClient,
  userId: string,
  currentRole: string,
  newRole: string,
): Promise<void> {
  if (currentRole === newRole) return;
  const blockers: string[] = [];
  const ropLead = await client.query(
    `SELECT 1 FROM rop_team_members WHERE rop_user_id=$1::uuid AND revoked_at IS NULL LIMIT 1`,
    [userId],
  );
  if (ropLead.rowCount) blockers.push("действующая команда РОП (руководитель)");
  const ropMember = await client.query(
    `SELECT 1 FROM rop_team_members WHERE member_user_id=$1::uuid AND revoked_at IS NULL LIMIT 1`,
    [userId],
  );
  if (ropMember.rowCount) blockers.push("действующая команда РОП (участник)");
  const coordLead = await client.query(
    `SELECT 1 FROM coordinator_team_assignments WHERE coordinator_user_id=$1::uuid AND revoked_at IS NULL LIMIT 1`,
    [userId],
  );
  if (coordLead.rowCount) blockers.push("действующая команда координатора (как РОА)");
  const coordRop = await client.query(
    `SELECT 1 FROM coordinator_team_assignments WHERE rop_user_id=$1::uuid AND revoked_at IS NULL LIMIT 1`,
    [userId],
  );
  if (coordRop.rowCount) blockers.push("действующая команда координатора (как РОП)");
  const delegator = await client.query(
    `SELECT 1 FROM delegations
      WHERE delegator_user_id=$1::uuid AND revoked_at IS NULL
        AND status IN ('draft', 'pending_approval', 'active') LIMIT 1`,
    [userId],
  );
  if (delegator.rowCount) blockers.push("активное замещение (передающий)");
  const assistant = await client.query(
    `SELECT 1 FROM delegations
      WHERE assistant_user_id=$1::uuid AND revoked_at IS NULL AND status='active'
        AND starts_at<=NOW() AND ends_at>NOW() LIMIT 1`,
    [userId],
  );
  if (assistant.rowCount) blockers.push("активное назначение ассистенту");
  const pendingAssistant = await client.query(
    `SELECT 1 FROM delegations d
      WHERE d.revoked_at IS NULL AND d.status IN ('draft', 'pending_approval')
        AND (d.assistant_user_id=$1::uuid
          OR EXISTS (
            SELECT 1 FROM delegation_change_requests r
             WHERE r.delegation_id=d.id AND r.status='pending_approval'
               AND r.proposed_assistant_user_id=$1::uuid
          )) LIMIT 1`,
    [userId],
  );
  if (pendingAssistant.rowCount) blockers.push("незавершённое назначение ассистенту");
  if (blockers.length) {
    throw new AccessServiceError(
      `Нельзя сменить роль: ${blockers.join("; ")}. Сначала завершите или отзовите связи.`,
      "CONFLICT",
    );
  }
}

function formatOrkSection(row: {
  ork_active: boolean | null;
  ork_role: string | null;
  ork_roles: string[] | null;
}): string {
  if (!row.ork_active) return "нет доступа";
  const roles = row.ork_roles?.length ? row.ork_roles : row.ork_role ? [row.ork_role] : [];
  if (!roles.length) return "нет доступа";
  return roles
    .map((r) => ORK_ROLE_LABELS[r as OrkRole] ?? r)
    .join(", ");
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
    last_login_at: Date | null;
    created_at: Date;
    password_must_change: boolean;
    ork_active: boolean | null;
    ork_role: string | null;
    ork_roles: string[] | null;
  }>(
    `SELECT u.id::text, u.email, u.full_name, u.role, u.status, u.b24_user_id::text,
            COALESCE(
              u.last_login_at,
              (SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id)
            ) AS last_login_at,
            u.created_at, u.password_must_change,
            p.active AS ork_active, p.ork_role, p.ork_roles
       FROM users u
       LEFT JOIN ork_profiles p ON p.user_id = u.id
      WHERE u.role = ANY($1::text[])
        AND ($2::boolean IS NOT TRUE OR u.b24_user_id IS NULL)
      ORDER BY u.full_name, u.email`,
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
    lastLoginAt: row.last_login_at ? row.last_login_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    passwordMustChange: row.password_must_change,
    orkSection: formatOrkSection(row),
  }));
}

async function rotateTemporaryPassword(
  client: PoolClient,
  user: LockedEmployee,
): Promise<{ temporaryPassword: string; wasInvited: boolean; beforeStatus: string; beforeMustChange: boolean }> {
  const tempPassword = mintTemporaryPasswordPlain();
  const passwordCheck = validatePasswordInput(tempPassword);
  if (!passwordCheck.ok) throw new AccessServiceError(passwordCheck.message, "VALIDATION");
  const passwordHash = await hashPassword(tempPassword);
  const wasInvited = user.status === "invited";
  const beforeStatus = user.status;
  const beforeMustChange = user.password_must_change;
  await client.query(
    `UPDATE users SET password_hash=$2, password_must_change=TRUE, status='active', updated_at=NOW()
     WHERE id=$1::uuid`,
    [user.id, passwordHash],
  );
  await revokeEmployeeSessionsAndRecoveries(client, user.id);
  if (wasInvited) {
    await onAccessInviteResolved(client, user.id);
  }
  return { temporaryPassword: tempPassword, wasInvited, beforeStatus, beforeMustChange };
}

export async function adminIssueEmployeeTemporaryPassword(actorUserId: string, targetUserId: string) {
  return withTransaction(async (client) => {
    const user = await lockEmployeeForAdminMutation(client, actorUserId, targetUserId);
    const rotated = await rotateTemporaryPassword(client, user);
    await writeEmployeeAudit(client, {
      actorUserId,
      targetUserId: user.id,
      action: ACCESS_AUDIT_ACTIONS.EMPLOYEE_TEMPORARY_PASSWORD,
      before: { status: rotated.beforeStatus, passwordMustChange: rotated.beforeMustChange },
      after: { status: "active", passwordMustChange: true, invitedResolved: rotated.wasInvited },
    });
    return {
      userId: user.id,
      email: user.email,
      fullName: user.full_name,
      temporaryPassword: rotated.temporaryPassword,
    };
  });
}

export async function adminPatchEmployee(
  actorUserId: string,
  targetUserId: string,
  raw: unknown,
): Promise<{ ok: true }> {
  const body = (raw ?? {}) as Record<string, unknown>;
  const hasRole = Object.prototype.hasOwnProperty.call(body, "role");
  const hasB24 =
    Object.prototype.hasOwnProperty.call(body, "b24UserId") ||
    Object.prototype.hasOwnProperty.call(body, "b24_user_id");
  if (!hasRole && !hasB24) {
    throw new AccessServiceError("Укажите роль и/или ID Битрикс24.", "VALIDATION");
  }
  return withTransaction(async (client) => {
    const user = await lockEmployeeForAdminMutation(client, actorUserId, targetUserId);
    const before: Record<string, unknown> = { role: user.role };
    if (user.b24_user_id !== null) before.b24UserId = Number(user.b24_user_id);
    const after: Record<string, unknown> = { ...before };

    if (hasRole) {
      const role = typeof body.role === "string" ? body.role : "";
      if (role === "admin") {
        throw new AccessServiceError("Роль администратора нельзя назначить.", "VALIDATION");
      }
      if (!isInternalLkRole(role)) {
        throw new AccessServiceError("Недопустимая роль сотрудника.", "VALIDATION");
      }
      await assertRoleChangeAllowed(client, user.id, user.role, role);
      if (user.role !== role) {
        await client.query(`UPDATE users SET role=$2, updated_at=NOW() WHERE id=$1::uuid`, [user.id, role]);
        after.role = role;
      }
    }

    if (hasB24) {
      const b24 = parseRequiredB24Field(body.b24UserId ?? body.b24_user_id);
      try {
        await setUserB24UserId(client, { userId: user.id, b24UserId: b24 });
        await syncOrkProfileB24(client, user.id, b24);
      } catch (error) {
        rethrowOnB24UniqueViolation(error);
      }
      after.b24UserId = b24;
    }

    await writeEmployeeAudit(client, {
      actorUserId,
      targetUserId: user.id,
      action: ACCESS_AUDIT_ACTIONS.EMPLOYEE_UPDATE,
      before,
      after,
    });
    return { ok: true };
  });
}

export async function adminDisableEmployee(actorUserId: string, targetUserId: string): Promise<{ ok: true }> {
  return withTransaction(async (client) => {
    const user = await lockEmployeeForAdminMutation(client, actorUserId, targetUserId);
    if (user.status === "disabled") {
      throw new AccessServiceError("Сотрудник уже отключён.", "CONFLICT");
    }
    const before = { status: user.status };
    await client.query(`UPDATE users SET status='disabled', updated_at=NOW() WHERE id=$1::uuid`, [user.id]);
    await revokeEmployeeSessionsAndRecoveries(client, user.id);
    await writeEmployeeAudit(client, {
      actorUserId,
      targetUserId: user.id,
      action: ACCESS_AUDIT_ACTIONS.EMPLOYEE_DISABLE,
      before,
      after: { status: "disabled" },
    });
    return { ok: true };
  });
}

export async function adminEnableEmployee(actorUserId: string, targetUserId: string) {
  return withTransaction(async (client) => {
    const user = await lockEmployeeForAdminMutation(client, actorUserId, targetUserId, { allowDisabled: true });
    if (user.status !== "disabled") {
      throw new AccessServiceError("Включить можно только отключённого сотрудника.", "CONFLICT");
    }
    const rotated = await rotateTemporaryPassword(client, user);
    await writeEmployeeAudit(client, {
      actorUserId,
      targetUserId: user.id,
      action: ACCESS_AUDIT_ACTIONS.EMPLOYEE_ENABLE,
      before: { status: "disabled" },
      after: { status: "active", passwordMustChange: true, invitedResolved: rotated.wasInvited },
    });
    return {
      userId: user.id,
      email: user.email,
      fullName: user.full_name,
      temporaryPassword: rotated.temporaryPassword,
    };
  });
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
  if (role === "admin") {
    throw new AccessServiceError("Роль администратора нельзя назначить.", "VALIDATION");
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