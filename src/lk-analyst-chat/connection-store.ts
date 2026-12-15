import type { Pool, PoolClient } from "pg";
import {
  decryptLkAnalystChatApiKey,
  encryptLkAnalystChatApiKey,
  maskLkAnalystChatApiKey,
} from "./connection-crypto";
import type {
  LkAnalystChatConnectionCredentials,
  LkAnalystChatConnectionPublic,
  LkAnalystChatConnectionRow,
  LkAnalystChatConnectionType,
} from "./connection-types";

type Db = Pool | PoolClient;

function toPublic(row: LkAnalystChatConnectionRow): LkAnalystChatConnectionPublic {
  return {
    id: row.id,
    type: row.type,
    label: row.label,
    apiUrl: row.api_url,
    model: row.model,
    keyMask: row.key_mask,
    isActive: row.is_active && !row.disabled_at,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    disabledAt: row.disabled_at ? row.disabled_at.toISOString() : null,
  };
}

export async function listLkAnalystChatConnections(db: Db): Promise<LkAnalystChatConnectionPublic[]> {
  const result = await db.query<LkAnalystChatConnectionRow>(
    `SELECT id, type, label, api_url, model, api_key_encrypted, key_mask, is_active,
            created_by_user_id, created_at, updated_at, disabled_at
       FROM lk_analyst_chat_connection
      ORDER BY created_at DESC`,
  );
  return result.rows.map(toPublic);
}

export async function loadActiveLkAnalystChatConnection(
  db: Db,
): Promise<LkAnalystChatConnectionCredentials | null> {
  const result = await db.query<LkAnalystChatConnectionRow>(
    `SELECT id, type, label, api_url, model, api_key_encrypted, key_mask, is_active,
            created_by_user_id, created_at, updated_at, disabled_at
       FROM lk_analyst_chat_connection
      WHERE is_active = TRUE AND disabled_at IS NULL
      LIMIT 1`,
  );
  const row = result.rows[0];
  if (!row) return null;
  const apiKey = decryptLkAnalystChatApiKey(row.api_key_encrypted);
  const model = row.model?.trim() || "";
  return {
    connectionId: row.id,
    type: row.type,
    apiUrl: row.api_url,
    model,
    apiKey,
  };
}

export type SaveLkAnalystChatConnectionInput = {
  type: LkAnalystChatConnectionType;
  label: string;
  apiUrl: string | null;
  model: string | null;
  apiKey: string;
  createdByUserId: string;
  replaceConnectionId?: string | null;
};

function isPool(db: Db): db is Pool {
  return typeof (db as Pool).connect === "function";
}

async function withWritableTransaction<T>(
  db: Db,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!isPool(db)) {
    return fn(db as PoolClient);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function saveLkAnalystChatConnection(
  db: Db,
  input: SaveLkAnalystChatConnectionInput,
): Promise<LkAnalystChatConnectionPublic> {
  const encrypted = encryptLkAnalystChatApiKey(input.apiKey);
  const keyMask = maskLkAnalystChatApiKey(input.apiKey);
  return withWritableTransaction(db, async (q) => {
    if (input.replaceConnectionId) {
      await q.query(
        `UPDATE lk_analyst_chat_connection
            SET disabled_at = NOW(), is_active = FALSE, updated_at = NOW()
          WHERE id = $1::uuid AND disabled_at IS NULL`,
        [input.replaceConnectionId],
      );
    }
    const inserted = await q.query<LkAnalystChatConnectionRow>(
      `INSERT INTO lk_analyst_chat_connection
         (type, label, api_url, model, api_key_encrypted, key_mask, created_by_user_id)
       VALUES ($1::lk_analyst_chat_connection_type, $2, $3, $4, $5, $6, $7::uuid)
       RETURNING id, type, label, api_url, model, api_key_encrypted, key_mask, is_active,
                 created_by_user_id, created_at, updated_at, disabled_at`,
      [
        input.type,
        input.label,
        input.apiUrl,
        input.model,
        encrypted,
        keyMask,
        input.createdByUserId,
      ],
    );
    return toPublic(inserted.rows[0]!);
  });
}

export async function activateLkAnalystChatConnection(
  db: Db,
  connectionId: string,
): Promise<LkAnalystChatConnectionPublic | null> {
  return withWritableTransaction(db, async (q) => {
    const target = await q.query<{ id: string }>(
      `SELECT id FROM lk_analyst_chat_connection WHERE id = $1::uuid AND disabled_at IS NULL`,
      [connectionId],
    );
    if (!target.rows[0]) return null;
    await q.query(
      `UPDATE lk_analyst_chat_connection
          SET is_active = FALSE, updated_at = NOW()
        WHERE is_active = TRUE AND disabled_at IS NULL`,
    );
    const updated = await q.query<LkAnalystChatConnectionRow>(
      `UPDATE lk_analyst_chat_connection
          SET is_active = TRUE, updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING id, type, label, api_url, model, api_key_encrypted, key_mask, is_active,
                  created_by_user_id, created_at, updated_at, disabled_at`,
      [connectionId],
    );
    return updated.rows[0] ? toPublic(updated.rows[0]) : null;
  });
}

export async function disableLkAnalystChatConnection(
  db: Db,
  connectionId: string,
): Promise<LkAnalystChatConnectionPublic | null> {
  const updated = await db.query<LkAnalystChatConnectionRow>(
    `UPDATE lk_analyst_chat_connection
        SET is_active = FALSE, disabled_at = NOW(), updated_at = NOW()
      WHERE id = $1::uuid AND disabled_at IS NULL
      RETURNING id, type, label, api_url, model, api_key_encrypted, key_mask, is_active,
                created_by_user_id, created_at, updated_at, disabled_at`,
    [connectionId],
  );
  return updated.rows[0] ? toPublic(updated.rows[0]) : null;
}