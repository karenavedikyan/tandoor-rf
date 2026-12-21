import type { Pool } from "pg";
import type { AccessContext } from "../../access/types";
import type { UserDto } from "../../shared/user";
import {
  countTanTrackerActItems as countTanTrackerActItemsDb,
  queryTanTrackerActTransferRows,
} from "../../tan-tracker/lk-act-items";
import type { UnifiedNotificationRow } from "../types";
import { tanTrackerActId } from "../ids";

export async function listTanTrackerActItems(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<UnifiedNotificationRow[]> {
  const rows = await queryTanTrackerActTransferRows(pool, authUser, access);
  return rows.slice(0, 100).map((row) => ({
    id: tanTrackerActId(row.public_code),
    source: "tan_tracker",
    kind: "transfer",
    title: row.actTitle,
    subtitle: `Тан-трекер · «${row.item_title || "Передача"}»`,
    at: new Date(row.due_at ?? row.created_at ?? Date.now()).toISOString(),
    href: `/tan-tracker#?tt_screen=detail&tt_id=${encodeURIComponent(row.public_code)}`,
    state: "act",
    done: false,
  }));
}

export async function countTanTrackerActItems(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<number> {
  return countTanTrackerActItemsDb(pool, authUser, access);
}