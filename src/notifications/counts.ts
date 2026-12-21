import type { Pool } from "pg";
import type { AccessContext } from "../access/types";
import type { UserDto } from "../shared/user";
import { isInternalLkRole } from "../shared/user";
import { buildAssignmentNotificationInboxWhere, type AssignmentActor } from "../access/assignments";
import { ADMIN_TASK_LK_EVENT } from "../admin-tasks/constants";
import { listOrkActItems } from "./sources/ork-act";
import { listAssignmentActItems } from "./sources/assignment-act";
import { listAdminTaskActItems } from "./sources/admin-task-act";
import { countTanTrackerActItems } from "./sources/tan-tracker-act";

async function countStoredFreshUnread(
  pool: Pool,
  userId: string,
  assignmentActor: AssignmentActor | null,
): Promise<number> {
  const tt = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM tt_lk_notifications
      WHERE user_id = $1::uuid AND read_at IS NULL AND event_type <> $2`,
    [userId, ADMIN_TASK_LK_EVENT],
  );
  let n = Number(tt.rows[0]?.n ?? 0);
  if (
    assignmentActor &&
    ["manager", "coordinator", "director", "rop", "assistant"].includes(assignmentActor.role)
  ) {
    const inboxParams: unknown[] = [assignmentActor.id];
    const inboxWhere = buildAssignmentNotificationInboxWhere(assignmentActor, inboxParams);
    const asn = await pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM assistant_assignment_notifications n
        WHERE ${inboxWhere} AND n.read_at IS NULL`,
      inboxParams,
    );
    n += Number(asn.rows[0]?.n ?? 0);
  }
  return n;
}

export async function buildNotificationCounts(
  pool: Pool,
  user: UserDto,
  access: AccessContext,
  assignmentActor: AssignmentActor | null,
): Promise<{ act: number; fresh: number }> {
  let act = (await listOrkActItems(pool, user.id)).length;

  if (isInternalLkRole(user.role)) {
    act += await countTanTrackerActItems(pool, user, access);
  }
  if (assignmentActor) {
    act += (await listAssignmentActItems(pool, assignmentActor)).length;
  }
  if (user.role === "admin") {
    act += (await listAdminTaskActItems(pool)).length;
  }

  const fresh = await countStoredFreshUnread(pool, user.id, assignmentActor);
  return { act, fresh };
}