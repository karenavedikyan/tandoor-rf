import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

let retryTable: boolean | null = null;
let retryTableCheckedAt = 0;

const RECHECK_MS = 3_000;

async function probeRetryTable(db: Db): Promise<boolean> {
  const r = await db.query<{ reg: string | null }>(
    `SELECT to_regclass('public.ork_b24_comment_attachment_retry')::text AS reg`,
  );
  return Boolean(r.rows[0]?.reg);
}

export async function b24CommentAttachmentRetryTableExists(db: Db): Promise<boolean> {
  const now = Date.now();
  if (retryTable === true && now - retryTableCheckedAt < RECHECK_MS) return true;
  if (retryTable === false && now - retryTableCheckedAt < RECHECK_MS) return false;
  retryTable = await probeRetryTable(db);
  retryTableCheckedAt = now;
  return retryTable;
}

export function resetB24AttachmentRetrySchemaCacheForTests(): void {
  retryTable = null;
  retryTableCheckedAt = 0;
}