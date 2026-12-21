import type { Pool } from "pg";
import type { AccessContext } from "../access/types";
import type { UserDto } from "../shared/user";
import { tanTrackerTransferActTitle } from "./act-notification-title";
import { resolveTanTrackerEffectiveUser } from "./effective-user";
import { findPartyByUserId } from "./repository";
import { isClosedTransferStatus } from "./types";

type TransferActRow = {
  public_code: string;
  item_title: string;
  status: string;
  holder_party_id: string;
  pending_party_id: string | null;
  due_at: Date | null;
  created_at: Date;
};

/** SQL: transfer is in «Ход за вами» for party (mirrors tanTrackerTransferActTitle). */
export function tanTrackerActTransferWhereSql(partyParamRef: string): string {
  return `t.deleted_at IS NULL AND t.general_archived_at IS NULL AND t.status <> 'obsolete'
    AND (
      (t.pending_party_id = ${partyParamRef} AND t.status NOT IN ('completed', 'obsolete'))
      OR (
        t.holder_party_id = ${partyParamRef}
        AND t.pending_party_id IS NULL
        AND t.status NOT IN ('completed', 'obsolete', 'delivered')
      )
    )`;
}

export async function queryTanTrackerActTransferRows(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<Array<TransferActRow & { actTitle: string }>> {
  const user = resolveTanTrackerEffectiveUser(authUser, access);
  const party = await findPartyByUserId(pool, user.id);
  if (!party) return [];
  const res = await pool.query<TransferActRow>(
    `SELECT t.public_code, t.item_title, t.status, t.holder_party_id::text, t.pending_party_id::text,
            t.due_at, t.created_at
       FROM tt_transfers t
      WHERE ${tanTrackerActTransferWhereSql("$1::uuid")}`,
    [party.id],
  );
  const actorPartyId = party.id;
  const out: Array<TransferActRow & { actTitle: string }> = [];
  for (const row of res.rows) {
    const status = isClosedTransferStatus(row.status) ? row.status : row.status;
    const actTitle = tanTrackerTransferActTitle({
      dueAt: row.due_at ? row.due_at.getTime() : null,
      status,
      pendingId: row.pending_party_id,
      holderId: row.holder_party_id,
      actorPartyId,
    });
    if (!actTitle) continue;
    out.push({ ...row, actTitle });
  }
  return out;
}

export async function countTanTrackerActItems(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<number> {
  const user = resolveTanTrackerEffectiveUser(authUser, access);
  const party = await findPartyByUserId(pool, user.id);
  if (!party) return 0;
  const res = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM tt_transfers t WHERE ${tanTrackerActTransferWhereSql("$1::uuid")}`,
    [party.id],
  );
  return Number(res.rows[0]?.n ?? 0);
}