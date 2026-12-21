import type { Pool } from "pg";
import { ADMIN_TASK_LK_EVENT } from "../../admin-tasks/constants";
import { loadOrkConfig } from "../../ork/config";
import { assignmentNotifications } from "../../access/assignments";
import type { AssignmentActor } from "../../access/assignments";
import { staffTransferLkDetailUrl } from "../../tan-tracker/staff-notification-route";
import { assignmentNotificationId, managerRoaFreshId, ttLkNotificationId } from "../ids";
import type { NotificationActor, UnifiedNotificationRow } from "../types";

function shortAssignmentMessage(message: string, kind: string, delegationId: string, assistantLine: string): string {
  if (/^review_/.test(kind)) {
    const score = message.match(/(\d)\s*из\s*5/);
    return score ? `Оценка · ${assistantLine} · ${score[1]}/5` : `Оценка · ${assistantLine}`;
  }
  return `Назначение №${delegationId.slice(0, 8)} · ${assistantLine}`;
}

export async function listStoredFreshAndEarlier(
  pool: Pool,
  actor: NotificationActor,
  assignmentActor: AssignmentActor | null,
): Promise<{ fresh: UnifiedNotificationRow[]; earlier: UnifiedNotificationRow[]; freshTotal: number; earlierTotal: number }> {
  const origin = loadOrkConfig().publicOrigin;
  const fresh: UnifiedNotificationRow[] = [];
  const earlier: UnifiedNotificationRow[] = [];

  const tt = await pool.query<{
    id: string;
    title: string;
    body: string;
    transfer_id: string | null;
    event_type: string;
    claim_id: string | null;
    created_at: Date;
    read_at: Date | null;
  }>(
    `SELECT n.id::text, n.title, n.body, n.transfer_id, n.event_type, n.claim_id::text,
            n.created_at, n.read_at
       FROM tt_lk_notifications n
      WHERE n.user_id = $1::uuid AND n.event_type <> $2
      ORDER BY n.created_at DESC
      LIMIT 120`,
    [actor.userId, ADMIN_TASK_LK_EVENT],
  );

  for (const row of tt.rows) {
    const isOrk = row.event_type.startsWith("ork.") || row.claim_id != null;
    const source = isOrk ? "ork" : "tan_tracker";
    const href =
      row.claim_id != null
        ? `/ork/claims/${row.claim_id}`
        : row.transfer_id && origin
          ? staffTransferLkDetailUrl(origin, row.transfer_id)
          : row.transfer_id
            ? `/tan-tracker#?tt_screen=detail&tt_id=${encodeURIComponent(row.transfer_id)}`
            : "/tan-tracker";
    const subtitle = isOrk
      ? row.body.split("\n")[0]?.slice(0, 120) || "Рекламация"
      : `Тан-трекер · «${row.body.slice(0, 80)}»`;
    const mapped: UnifiedNotificationRow = {
      id: ttLkNotificationId(row.id),
      source,
      kind: "event",
      title: row.title,
      subtitle,
      at: row.created_at.toISOString(),
      href,
      state: row.read_at ? "old" : "new",
      done: false,
    };
    (row.read_at ? earlier : fresh).push(mapped);
  }

  if (assignmentActor && ["manager", "coordinator", "director", "rop", "assistant"].includes(assignmentActor.role)) {
    if (!actor.previewReadOnly) {
      await assignmentNotifications(assignmentActor, 1, false, actor.previewReadOnly);
    }
    const inboxParams: unknown[] = [assignmentActor.id];
    const privateScope =
      assignmentActor.role === "manager"
        ? `(n.kind IN('review_required','review_submitted') AND EXISTS(SELECT 1 FROM delegations rd WHERE rd.id=n.delegation_id AND rd.delegator_user_id=$1))`
        : ["coordinator", "director"].includes(assignmentActor.role)
          ? `n.kind='review_received'`
          : "FALSE";
    const teamScope =
      assignmentActor.role === "rop"
        ? ` AND EXISTS (SELECT 1 FROM delegations d WHERE d.id=n.delegation_id)`
        : "";
    const inboxWhere = `n.user_id=$1 AND (n.kind NOT IN('review_required','review_submitted','review_received') OR ${privateScope})${teamScope}`;
    const asn = await pool.query<{
      id: string;
      delegation_id: string;
      kind: string;
      title: string;
      message: string;
      created_at: Date;
      read_at: Date | null;
      assistant_name: string;
    }>(
      `SELECT n.id, n.delegation_id, n.kind, n.title, n.message, n.created_at, n.read_at,
              a.full_name AS assistant_name
         FROM assistant_assignment_notifications n
         JOIN delegations d ON d.id = n.delegation_id
         JOIN users a ON a.id = d.assistant_user_id
        WHERE ${inboxWhere}
        ORDER BY n.created_at DESC
        LIMIT 80`,
      inboxParams,
    );
    for (const row of asn.rows) {
      const href =
        /^review_/.test(row.kind)
          ? `/access?review=${encodeURIComponent(row.delegation_id)}`
          : assignmentActor.role === "assistant" &&
              ["approve", "approve_change", "access_starting"].includes(row.kind)
            ? "/clients?v3mode=1&v3entity=legal_grouped"
            : `/access?assignment=${encodeURIComponent(row.delegation_id)}`;
      const mapped: UnifiedNotificationRow = {
        id: assignmentNotificationId(row.id),
        source: "assignment",
        kind: /^review_/.test(row.kind) ? "review" : "assignment",
        title: row.title,
        subtitle: shortAssignmentMessage(row.message, row.kind, row.delegation_id, row.assistant_name),
        at: row.created_at.toISOString(),
        href,
        state: row.read_at ? "old" : "new",
        done: false,
      };
      (row.read_at ? earlier : fresh).push(mapped);
    }
  }

  if (assignmentActor?.role === "manager") {
    const pending = await pool.query<{ id: string; updated_at: Date; assistant_name: string }>(
      `SELECT d.id::text, d.updated_at, a.full_name AS assistant_name
         FROM delegations d
         JOIN users a ON a.id = d.assistant_user_id
        WHERE d.delegator_user_id = $1::uuid AND d.status = 'pending_approval'
        ORDER BY d.updated_at DESC LIMIT 10`,
      [assignmentActor.id],
    );
    for (const d of pending.rows) {
      fresh.push({
        id: managerRoaFreshId(d.id),
        source: "assignment",
        kind: "assignment",
        title: "Заявка на согласовании у РОА",
        subtitle: `Назначение №${d.id.slice(0, 8)} · ${d.assistant_name}`,
        at: d.updated_at.toISOString(),
        href: `/access?assignment=${encodeURIComponent(d.id)}`,
        state: "new",
        done: false,
      });
    }
  }

  fresh.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  earlier.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const freshTotal = fresh.length;
  const earlierTotal = earlier.length;
  return {
    fresh: fresh.slice(0, 50),
    earlier: earlier.slice(0, 20),
    freshTotal,
    earlierTotal,
  };
}

export async function markStoredRead(
  pool: Pool,
  userId: string,
  ids: string[],
): Promise<void> {
  const ttIds: string[] = [];
  const asnIds: string[] = [];
  for (const id of ids) {
    if (id.startsWith("tan_tracker:lk:")) ttIds.push(id.slice("tan_tracker:lk:".length));
    if (id.startsWith("assignment:lk:")) asnIds.push(id.slice("assignment:lk:".length));
  }
  if (ttIds.length) {
    await pool.query(
      `UPDATE tt_lk_notifications SET read_at = COALESCE(read_at, NOW())
        WHERE user_id = $1::uuid AND id = ANY($2::uuid[])`,
      [userId, ttIds],
    );
  }
  if (asnIds.length) {
    await pool.query(
      `UPDATE assistant_assignment_notifications SET read_at = COALESCE(read_at, NOW())
        WHERE user_id = $1::uuid AND id = ANY($2::uuid[])`,
      [userId, asnIds],
    );
  }
}

export async function markAllStoredFreshRead(pool: Pool, userId: string): Promise<void> {
  await pool.query(
    `UPDATE tt_lk_notifications SET read_at = NOW()
      WHERE user_id = $1::uuid AND read_at IS NULL AND event_type <> $2`,
    [userId, ADMIN_TASK_LK_EVENT],
  );
  await pool.query(
    `UPDATE assistant_assignment_notifications SET read_at = NOW()
      WHERE user_id = $1::uuid AND read_at IS NULL`,
    [userId],
  );
}