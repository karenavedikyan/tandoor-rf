import { USER_ROLES, type UserRole } from "./user";

/** LK staff roles that must have a Bitrix24 user id when provisioned or edited. */
export function isInternalLkRole(role: string): role is UserRole {
  return (USER_ROLES as readonly string[]).includes(role);
}

export function parseUserB24UserId(raw: unknown): number | null | undefined {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isSafeInteger(n) && n > 0) {
      return n;
    }
  }
  return undefined;
}

export const EFFECTIVE_USER_B24_SQL = `COALESCE(u.b24_user_id, CASE WHEN p.active THEN p.b24_user_id ELSE NULL END)`;

export function effectiveB24UserId(
  usersValue: string | number | null | undefined,
  orkValue: string | number | null | undefined,
  orkActive = true,
): number | null {
  if (usersValue !== null && usersValue !== undefined && usersValue !== "") {
    return Number(usersValue);
  }
  if (orkActive && orkValue !== null && orkValue !== undefined && orkValue !== "") {
    return Number(orkValue);
  }
  return null;
}

export const B24_ID_DUPLICATE_MESSAGE = "Этот ID Б24 уже указан у другого сотрудника.";
export const B24_ID_REQUIRED_MESSAGE = "Укажите ваш ID в Битрикс24 (целое число больше нуля).";