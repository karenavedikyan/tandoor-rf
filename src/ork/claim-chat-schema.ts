import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";

type Db = Pool | PoolClient;

let threadsTable: boolean | null = null;
let threadIdColumn: boolean | null = null;

export const CLAIM_CHAT_UPGRADING_MESSAGE =
  "Чат обновляется, попробуйте через несколько минут.";

export async function claimChatThreadsTableExists(db: Db): Promise<boolean> {
  if (threadsTable !== null) return threadsTable;
  const r = await db.query<{ reg: string | null }>(
    `SELECT to_regclass('public.ork_claim_chat_threads')::text AS reg`,
  );
  threadsTable = Boolean(r.rows[0]?.reg);
  return threadsTable;
}

export async function claimChatThreadIdColumnExists(db: Db): Promise<boolean> {
  if (threadIdColumn !== null) return threadIdColumn;
  const r = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ork_claim_chat_messages' AND column_name = 'thread_id'
     ) AS ok`,
  );
  threadIdColumn = Boolean(r.rows[0]?.ok);
  return threadIdColumn;
}

/** New claim-chats routes need migration 117 threads table. */
export async function assertClaimChatsFeatureReady(db: Db): Promise<void> {
  if (!(await claimChatThreadsTableExists(db))) {
    throw new OrkError(503, "SERVICE_UNAVAILABLE", CLAIM_CHAT_UPGRADING_MESSAGE);
  }
}

export function resetClaimChatSchemaCacheForTests(): void {
  threadsTable = null;
  threadIdColumn = null;
}