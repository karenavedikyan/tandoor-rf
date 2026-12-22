import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";
import {
  claimChatMessageKindColumnExists,
  claimChatThreadIdColumnExists,
  claimChatThreadsTableExists,
} from "./claim-chat-schema";

type Db = Pool | PoolClient;

export async function ensureCommonThread(db: Db, claimId: string): Promise<number> {
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO ork_claim_chat_threads (claim_id, kind)
     VALUES ($1::uuid, 'common')
     ON CONFLICT (claim_id) WHERE (kind = 'common') DO NOTHING
     RETURNING id::text`,
    [claimId],
  );
  if (inserted.rows[0]) return Number(inserted.rows[0].id);
  const existing = await db.query<{ id: string }>(
    `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'common' LIMIT 1`,
    [claimId],
  );
  if (!existing.rows[0]) throw new OrkError(500, "INTERNAL", "Не удалось открыть общую переписку.");
  return Number(existing.rows[0].id);
}

/** SQL fragment for block-1 chat: common thread + human/agent user messages only. */
export async function block1ChatScopeSql(db: Db, claimIdPlaceholder: string, msgAlias = "ork_claim_chat_messages"): Promise<string> {
  if (!(await claimChatThreadsTableExists(db))) return "";
  const parts: string[] = [];
  if (await claimChatMessageKindColumnExists(db)) {
    parts.push(`COALESCE(${msgAlias}.message_kind, 'user') = 'user'`);
  }
  if (await claimChatThreadIdColumnExists(db)) {
    parts.push(`(
      ${msgAlias}.thread_id IS NULL OR ${msgAlias}.thread_id IN (
        SELECT id FROM ork_claim_chat_threads
         WHERE claim_id = ${claimIdPlaceholder}::uuid AND kind = 'common' AND deleted_at IS NULL
      )
    )`);
  }
  if (!parts.length) return "";
  return ` AND ${parts.join(" AND ")}`;
}

export async function claimChatStorageReady(db: Db): Promise<boolean> {
  if (!(await claimChatThreadsTableExists(db))) return false;
  return claimChatThreadIdColumnExists(db);
}

/** Block-1 common thread + human/agent user messages; claim id comes from message row (batch-safe). */
export async function block1ChatBatchScopeSql(db: Db, msgAlias = "m"): Promise<string> {
  const parts: string[] = [`${msgAlias}.author_kind IN ('human', 'agent')`];
  if (await claimChatMessageKindColumnExists(db)) {
    parts.push(`COALESCE(${msgAlias}.message_kind, 'user') = 'user'`);
  }
  if (await claimChatThreadIdColumnExists(db)) {
    parts.push(`(
      ${msgAlias}.thread_id IS NULL OR ${msgAlias}.thread_id IN (
        SELECT t.id FROM ork_claim_chat_threads t
         WHERE t.claim_id = ${msgAlias}.claim_id AND t.kind = 'common' AND t.deleted_at IS NULL
      )
    )`);
  }
  if (!(await claimChatThreadsTableExists(db))) {
    return parts.length ? ` AND ${parts.join(" AND ")}` : "";
  }
  return parts.length ? ` AND ${parts.join(" AND ")}` : "";
}