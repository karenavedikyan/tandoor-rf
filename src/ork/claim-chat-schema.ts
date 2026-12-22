import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";

type Db = Pool | PoolClient;

let threadsTable: boolean | null = null;
let threadsTableCheckedAt = 0;
let threadIdColumn: boolean | null = null;
let threadIdColumnCheckedAt = 0;
let messageKindColumn: boolean | null = null;
let messageKindColumnCheckedAt = 0;

const RECHECK_MS = 3_000;

export const CLAIM_CHAT_UPGRADING_MESSAGE =
  "Чат обновляется, попробуйте через несколько минут.";

async function probeThreadsTable(db: Db): Promise<boolean> {
  const r = await db.query<{ reg: string | null }>(
    `SELECT to_regclass('public.ork_claim_chat_threads')::text AS reg`,
  );
  return Boolean(r.rows[0]?.reg);
}

export async function claimChatThreadsTableExists(db: Db): Promise<boolean> {
  const now = Date.now();
  if (threadsTable === true && now - threadsTableCheckedAt < RECHECK_MS) return true;
  if (threadsTable === false && now - threadsTableCheckedAt < RECHECK_MS) return false;
  threadsTable = await probeThreadsTable(db);
  threadsTableCheckedAt = now;
  return threadsTable;
}

export async function claimChatThreadIdColumnExists(db: Db): Promise<boolean> {
  const now = Date.now();
  if (threadIdColumn !== null && now - threadIdColumnCheckedAt < RECHECK_MS) return threadIdColumn;
  const r = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ork_claim_chat_messages' AND column_name = 'thread_id'
     ) AS ok`,
  );
  threadIdColumn = Boolean(r.rows[0]?.ok);
  threadIdColumnCheckedAt = now;
  return threadIdColumn;
}

export async function claimChatMessageKindColumnExists(db: Db): Promise<boolean> {
  const now = Date.now();
  if (messageKindColumn !== null && now - messageKindColumnCheckedAt < RECHECK_MS) return messageKindColumn;
  const r = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ork_claim_chat_messages' AND column_name = 'message_kind'
     ) AS ok`,
  );
  messageKindColumn = Boolean(r.rows[0]?.ok);
  messageKindColumnCheckedAt = now;
  return messageKindColumn;
}

export async function assertClaimChatsFeatureReady(db: Db): Promise<void> {
  if (!(await claimChatThreadsTableExists(db))) {
    throw new OrkError(503, "SERVICE_UNAVAILABLE", CLAIM_CHAT_UPGRADING_MESSAGE);
  }
}

export function resetClaimChatSchemaCacheForTests(): void {
  threadsTable = null;
  threadsTableCheckedAt = 0;
  threadIdColumn = null;
  threadIdColumnCheckedAt = 0;
  messageKindColumn = null;
  messageKindColumnCheckedAt = 0;
}