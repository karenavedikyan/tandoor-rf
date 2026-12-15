import type { Pool, PoolClient } from "pg";
import { constantTimeEqual, generateMcpToken, hashMcpToken } from "./crypto";

export type McpTokenRow = {
  id: string;
  user_id: string;
  label: string;
  token_hash: string;
  created_by: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  expires_at: Date | null;
  ork_executor: boolean;
};

type Db = Pool | PoolClient;

export async function findMcpTokenByHash(db: Db, tokenHash: string): Promise<McpTokenRow | null> {
  const r = await db.query<McpTokenRow>(
  `SELECT id::text, user_id::text, label, token_hash, created_by::text,
          created_at, last_used_at, revoked_at, expires_at, ork_executor
     FROM mcp_tokens
    WHERE token_hash = $1 AND revoked_at IS NULL
    LIMIT 1`,
    [tokenHash],
  );
  return r.rows[0] ?? null;
}

export async function authenticateMcpBearer(db: Db, bearer: string): Promise<McpTokenRow | null> {
  const trimmed = bearer.trim();
  if (!trimmed.startsWith("mcp_") || trimmed.length < 20) return null;
  const hash = hashMcpToken(trimmed);
  const row = await findMcpTokenByHash(db, hash);
  if (!row) return null;
  if (!constantTimeEqual(hash, row.token_hash)) return null;
  if (row.expires_at && row.expires_at.getTime() <= Date.now()) return null;
  return row;
}

export async function touchMcpTokenLastUsed(db: Db, tokenId: string): Promise<void> {
  await db.query(`UPDATE mcp_tokens SET last_used_at = NOW() WHERE id = $1::uuid`, [tokenId]);
}

export async function createMcpToken(db: Db, input: {
  userId: string;
  label: string;
  createdBy: string;
  expiresAt?: Date | null;
  orkExecutor?: boolean;
}): Promise<{ tokenId: string; token: string }> {
  const token = generateMcpToken();
  const tokenHash = hashMcpToken(token);
  const r = await db.query<{ id: string }>(
    `INSERT INTO mcp_tokens (user_id, label, token_hash, created_by, expires_at, ork_executor)
     VALUES ($1::uuid, $2, $3, $4::uuid, $5, $6)
     RETURNING id::text`,
    [input.userId, input.label.trim(), tokenHash, input.createdBy, input.expiresAt ?? null, input.orkExecutor === true],
  );
  const tokenId = r.rows[0]?.id;
  if (!tokenId) throw new Error("mcp_tokens insert failed");
  return { tokenId, token };
}

export async function revokeMcpToken(db: Db, tokenId: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE mcp_tokens SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = $1::uuid AND revoked_at IS NULL`,
    [tokenId],
  );
  return (r.rowCount ?? 0) > 0;
}