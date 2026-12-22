import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import { OrkValidationError } from "./validate";

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

type Db = Pool | PoolClient;

export function parseIdempotencyKey(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const key = String(raw).trim();
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new OrkValidationError("Idempotency-Key: латиница, цифры, ._:- до 128 символов.");
  }
  return key;
}

export function idempotencyRequestHash(route: string, body: unknown): string {
  return crypto.createHash("sha256").update(`${route}\n${JSON.stringify(body ?? null)}`).digest("hex");
}

export type IdempotencyStored = {
  status: number;
  body: unknown;
};

export async function loadIdempotencyReplay(
  db: Db,
  key: string,
  route: string,
  requestHash: string,
): Promise<IdempotencyStored | "conflict" | null> {
  const prior = await db.query<{ request_hash: string; response_status: number; response_body: unknown }>(
    "SELECT request_hash, response_status, response_body FROM ork_api_idempotency WHERE idempotency_key=$1 AND route=$2",
    [key, route],
  );
  const row = prior.rows[0];
  if (!row) return null;
  if (row.request_hash !== requestHash) return "conflict";
  if (row.response_status < 200) return null;
  return { status: row.response_status, body: row.response_body };
}

export async function storeIdempotency(
  db: Db,
  key: string,
  route: string,
  requestHash: string,
  status: number,
  body: unknown,
): Promise<void> {
  if (status >= 500) return;
  await db.query(
    `INSERT INTO ork_api_idempotency (idempotency_key, route, request_hash, response_status, response_body)
     VALUES ($1,$2,$3,$4,$5::jsonb)
     ON CONFLICT (idempotency_key, route) DO UPDATE SET
       response_status = EXCLUDED.response_status,
       response_body = EXCLUDED.response_body,
       request_hash = EXCLUDED.request_hash
     WHERE ork_api_idempotency.response_status < 200`,
    [key, route, requestHash, status, JSON.stringify(body)],
  );
}

/** Reserve key before side effects; returns stored response if request already finished. */
export async function beginIdempotentRequest(
  db: Db,
  key: string,
  route: string,
  requestHash: string,
): Promise<IdempotencyStored | "conflict" | null> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))`, [route, key]);
  const prior = await loadIdempotencyReplay(db, key, route, requestHash);
  if (prior === "conflict") return "conflict";
  if (prior) return prior;
  await db.query(
    `INSERT INTO ork_api_idempotency (idempotency_key, route, request_hash, response_status, response_body)
     VALUES ($1,$2,$3,102,'null'::jsonb)
     ON CONFLICT (idempotency_key, route) DO NOTHING`,
    [key, route, requestHash],
  );
  const again = await loadIdempotencyReplay(db, key, route, requestHash);
  if (again && again !== "conflict") return again;
  return null;
}

export function stripIdempotencyKey<T extends Record<string, unknown>>(args: T): Omit<T, "idempotency_key"> {
  const { idempotency_key: _ignored, ...rest } = args;
  return rest;
}