import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import { AgentChatValidationError } from "./validate";

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

type Db = Pool | PoolClient;

export function parseIdempotencyKey(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const key = String(raw).trim();
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new AgentChatValidationError("Idempotency-Key: латиница, цифры, ._:- до 128 символов.");
  }
  return key;
}

export function idempotencyRequestHash(route: string, body: unknown): string {
  return crypto.createHash("sha256").update(`${route}\n${JSON.stringify(body ?? null)}`).digest("hex");
}

export type IdempotencyStored = { status: number; body: unknown };

export async function loadIdempotencyReplay(
  db: Db,
  agentId: string,
  key: string,
  route: string,
  requestHash: string,
): Promise<IdempotencyStored | "conflict" | null> {
  const prior = await db.query<{ request_hash: string; response_status: number; response_body: unknown }>(
    `SELECT request_hash, response_status, response_body
       FROM agent_chat_api_idempotency
      WHERE agent_id = $1::uuid AND idempotency_key = $2 AND route = $3`,
    [agentId, key, route],
  );
  const row = prior.rows[0];
  if (!row) return null;
  if (row.request_hash !== requestHash) return "conflict";
  return { status: row.response_status, body: row.response_body };
}

export async function storeIdempotency(
  db: Db,
  agentId: string,
  key: string,
  route: string,
  requestHash: string,
  status: number,
  body: unknown,
): Promise<void> {
  if (status >= 500) return;
  await db.query(
    `INSERT INTO agent_chat_api_idempotency (agent_id, idempotency_key, route, request_hash, response_status, response_body)
     VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT DO NOTHING`,
    [agentId, key, route, requestHash, status, JSON.stringify(body)],
  );
}