import type { PoolClient } from "pg";
import { B24_ID_DUPLICATE_MESSAGE, parseUserB24UserId } from "../shared/b24-user-id";
import { isInternalLkRole } from "../shared/user";
import { AccessServiceError } from "../access/db";

export type SetUserB24Input = {
  userId: string;
  b24UserId: number;
  allowClear?: boolean;
};

export function assertParsedB24ForInternal(
  role: string,
  parsed: number | null | undefined,
  opts: { required: boolean },
): number {
  if (!isInternalLkRole(role)) {
    if (parsed === undefined || parsed === null) {
      return 0;
    }
    throw new AccessServiceError("ID Б24 задаётся только для сотрудников ЛК.", "VALIDATION");
  }
  if (parsed === undefined) {
    throw new AccessServiceError("Некорректный ID Б24.", "VALIDATION");
  }
  if (parsed === null) {
    if (opts.required) {
      throw new AccessServiceError("Укажите ID Б24.", "VALIDATION");
    }
    return 0;
  }
  return parsed;
}

export function rethrowOnB24UniqueViolation(error: unknown): never {
  if (error instanceof AccessServiceError) {
    throw error;
  }
  if ((error as { code?: string }).code === "23505") {
    throw new AccessServiceError(B24_ID_DUPLICATE_MESSAGE, "CONFLICT");
  }
  throw error;
}

export function parseRequiredB24Field(raw: unknown): number {
  const parsed = parseUserB24UserId(raw);
  if (parsed === undefined || parsed === null) {
    throw new AccessServiceError("Укажите ID Б24 (целое число больше нуля).", "VALIDATION");
  }
  return parsed;
}

export async function setUserB24UserId(client: PoolClient, input: SetUserB24Input): Promise<void> {
  if (!input.allowClear && input.b24UserId <= 0) {
    throw new AccessServiceError("Укажите ID Б24 (целое число больше нуля).", "VALIDATION");
  }
  try {
    await client.query(
      `UPDATE users SET b24_user_id = $2, updated_at = NOW() WHERE id = $1::uuid`,
      [input.userId, input.b24UserId],
    );
  } catch (error) {
    rethrowOnB24UniqueViolation(error);
  }
}

export async function syncOrkProfileB24(
  client: PoolClient,
  userId: string,
  b24UserId: number | null,
): Promise<void> {
  if (b24UserId === null) {
    return;
  }
  try {
    await client.query(
      `INSERT INTO ork_profiles (user_id, b24_user_id, active) VALUES ($1::uuid, $2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id = EXCLUDED.b24_user_id, updated_at = NOW()
       WHERE ork_profiles.b24_user_id IS DISTINCT FROM EXCLUDED.b24_user_id`,
      [userId, b24UserId],
    );
  } catch (error) {
    rethrowOnB24UniqueViolation(error);
  }
}