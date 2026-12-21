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
      WHERE t.deleted_at IS NULL AND t.general_archived_at IS NULL
        AND (t.holder_party_id = $1::uuid OR t.pending_party_id = $1::uuid)
        AND t.status NOT IN ('obsolete')`,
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
  const rows = await queryTanTrackerActTransferRows(pool, authUser, access);
  return rows.length;
}