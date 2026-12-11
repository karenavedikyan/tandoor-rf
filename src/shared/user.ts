import { effectiveB24UserId, isInternalLkRole } from "./b24-user-id";

export const USER_ROLES = [
  "admin",
  "director",
  "rop",
  "regional_manager",
  "manager",
  "marketer",
  "analyst",
  "category_manager",
  "assistant",
  "coordinator",
] as const;

/** Roles that may call read-only clients API when scope permits. */
export const CLIENT_READ_ROLES = [
  "admin",
  "director",
  "rop",
  "regional_manager",
  "manager",
  "assistant",
] as const;

export type ClientReadRole = (typeof CLIENT_READ_ROLES)[number];

export function isClientReadRole(role: string): role is ClientReadRole {
  return (CLIENT_READ_ROLES as readonly string[]).includes(role);
}

export type UserRole = (typeof USER_ROLES)[number];

export const USER_STATUSES = ["invited", "active", "disabled"] as const;

export type UserStatus = (typeof USER_STATUSES)[number];

export type UserDto = {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  additionalPhone?: string | null;
  role: UserRole;
  status: UserStatus;
  lastLoginAt: string | null;
  /** True when the user must change a provisioned temporary password before using the LK. */
  mustChangePassword?: boolean;
  /** Bitrix24 user id when set on the LK account. */
  b24UserId?: number | null;
  /** Staff without b24 id: show reminder banner (login is not blocked). */
  needsB24UserId?: boolean;
};

export function toUserDto(row: {
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  additional_phone?: string | null;
  role: string;
  status: string;
  last_login_at: Date | string | null;
  password_must_change?: boolean;
  b24_user_id?: string | number | null;
  ork_b24_user_id?: string | number | null;
  ork_profile_active?: boolean | null;
}): UserDto {
  const dto: UserDto = {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    role: row.role as UserRole,
    status: row.status as UserStatus,
    lastLoginAt: row.last_login_at
      ? row.last_login_at instanceof Date
        ? row.last_login_at.toISOString()
        : String(row.last_login_at)
      : null,
  };
  if (row.password_must_change) {
    dto.mustChangePassword = true;
  }
  if ("additional_phone" in row) dto.additionalPhone = row.additional_phone ?? null;
  const b24 = effectiveB24UserId(
    row.b24_user_id ?? null,
    row.ork_b24_user_id ?? null,
    row.ork_profile_active ?? false,
  );
  if (b24 !== null) {
    dto.b24UserId = b24;
  } else {
    dto.b24UserId = null;
  }
  if (isInternalLkRole(row.role) && row.status === "active" && b24 === null) {
    dto.needsB24UserId = true;
  }
  return dto;
}

export { isInternalLkRole } from "./b24-user-id";
