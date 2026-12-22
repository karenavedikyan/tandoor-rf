import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;
import type { OrkActor } from "./access";
import { canActOnClaimIntake } from "./claim-intake-access";
import { OrkError } from "./errors";

export type ClaimChatThreadKind = "common" | "dm" | "group";

export type ClaimChatThreadRow = {
  id: string;
  claim_id: string;
  kind: ClaimChatThreadKind;
  title: string;
  dm_human_user_id: string | null;
  dm_agent_code: string | null;
  created_by_user_id: string | null;
  deleted_at: Date | null;
};

export type ClaimLifecycleRow = {
  manual_by: string | null;
  closed_at: Date | null;
  archived_at: Date | null;
  deleted_at: Date | null;
  responsible_user_id: string | null;
};

export function threadWriteBlockedReason(row: ClaimLifecycleRow): "manual" | "closed" | "archived" | "deleted" | null {
  if (row.manual_by) return "manual";
  if (row.deleted_at) return "deleted";
  if (row.archived_at) return "archived";
  if (row.closed_at) return "closed";
  return null;
}

export function canWriteClaimChat(actor: OrkActor, claim: ClaimLifecycleRow): boolean {
  if (threadWriteBlockedReason(claim)) return false;
  return canActOnClaimIntake(actor, claim);
}

export async function loadThreadOr404(
  db: Db,
  threadId: number,
  claimId: string,
): Promise<ClaimChatThreadRow> {
  const r = await db.query<ClaimChatThreadRow>(
    `SELECT id::text, claim_id::text, kind, title, dm_human_user_id::text, dm_agent_code,
            created_by_user_id::text, deleted_at
       FROM ork_claim_chat_threads
      WHERE id = $1 AND claim_id = $2::uuid`,
    [threadId, claimId],
  );
  const row = r.rows[0];
  if (!row || row.deleted_at) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
  return row;
}

export async function isThreadMemberHuman(db: Db, threadId: number, userId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL
      LIMIT 1`,
    [threadId, userId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function isThreadMemberAgent(db: Db, threadId: number, agentCode: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL
      LIMIT 1`,
    [threadId, agentCode],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function assertMayViewThread(
  db: Db,
  thread: ClaimChatThreadRow,
  actor: OrkActor,
  claim: ClaimLifecycleRow,
  mayViewClaim: boolean,
): Promise<"write" | "read"> {
  if (thread.kind === "common") {
    if (!mayViewClaim) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
    return canWriteClaimChat(actor, claim) ? "write" : "read";
  }
  if (thread.kind === "dm") {
    const isAuthor = thread.dm_human_user_id === actor.userId;
    if (actor.isAdmin && !isAuthor) return "read";
    if (isAuthor) return canWriteClaimChat(actor, claim) ? "write" : "read";
    throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
  }
  if (thread.kind === "group") {
    const member = await isThreadMemberHuman(db, Number(thread.id), actor.userId);
    if (actor.isAdmin && !member) return "read";
    if (member) return canWriteClaimChat(actor, claim) ? "write" : "read";
    throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
  }
  throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
}