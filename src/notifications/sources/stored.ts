import type { Pool } from "pg";
import { ADMIN_TASK_LK_EVENT } from "../../admin-tasks/constants";
import { ORK_DM_AGENT_BODY_PREFIX, ORK_GROUP_THREAD_BODY_PREFIX } from "../../ork/claim-lk-event-types";
import {
  assignmentNotifications,
  buildAssignmentNotificationInboxWhere,
  type AssignmentActor,
} from "../../access/assignments";
import { assignmentNotificationId, ttLkNotificationId } from "../ids";
import type { NotificationActor, UnifiedNotificationRow } from "../types";

const ADMIN_TASK_SOURCE_LABELS: Record<string, string> = {
  kb: "База знаний",
  ork: "ОРК",
  access: "Доступ",
};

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
    let href =
      row.claim_id != null && row.event_type === "ork.claim.chat_agent"
        ? `/ork/claims/${row.claim_id}?pane=chat`
        : row.claim_id != null
          ? `/ork/claims/${row.claim_id}`
          : row.transfer_id
            ? `/tan-tracker#?tt_screen=detail&tt_id=${encodeURIComponent(row.transfer_id)}`
            : "/tan-tracker";
    if (row.claim_id != null && row.event_type === "ork.claim.chat_agent_dm") {
      const idx = row.body.indexOf(ORK_DM_AGENT_BODY_PREFIX);
      const agentCode = idx >= 0 ? row.body.slice(idx + ORK_DM_AGENT_BODY_PREFIX.length).split("\n")[0]?.trim() : "";
      href = agentCode
        ? `/ork/chats?claim=${encodeURIComponent(row.claim_id)}&agent=${encodeURIComponent(agentCode)}`
        : `/ork/chats?claim=${encodeURIComponent(row.claim_id)}`;
    }
    if (row.claim_id != null && row.event_type === "ork.claim.chat_agent_group") {
      const idx = row.body.indexOf(ORK_GROUP_THREAD_BODY_PREFIX);
      const threadId = idx >= 0 ? row.body.slice(idx + ORK_GROUP_THREAD_BODY_PREFIX.length).split("\n")[0]?.trim() : "";
      href = threadId
        ? `/ork/chats?claim=${encodeURIComponent(row.claim_id)}&thread=${encodeURIComponent(threadId)}`
        : `/ork/chats?claim=${encodeURIComponent(row.claim_id)}`;
    }
    const publicBody = row.body
      .split("\n")
      .filter((line) => !line.startsWith(ORK_DM_AGENT_BODY_PREFIX) && !line.startsWith(ORK_GROUP_THREAD_BODY_PREFIX))
      .join("\n");
    const subtitle = isOrk
      ? publicBody.split("\n")[0]?.slice(0, 160) || "Рекламация"
      : `Тан-трекер · «${publicBody.slice(0, 80)}»`;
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
    const inboxWhere = buildAssignmentNotificationInboxWhere(assignmentActor, inboxParams);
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
  assignmentActor: AssignmentActor | null,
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
  if (asnIds.length && assignmentActor) {
    const inboxParams: unknown[] = [assignmentActor.id];
    const inboxWhere = buildAssignmentNotificationInboxWhere(assignmentActor, inboxParams);
    await pool.query(
      `UPDATE assistant_assignment_notifications n SET read_at = COALESCE(read_at, NOW())
        WHERE ${inboxWhere} AND n.id = ANY($${inboxParams.length + 1}::uuid[])`,
      [...inboxParams, asnIds],
    );
  }
}

export async function markAllStoredFreshRead(
  pool: Pool,
  userId: string,
  assignmentActor: AssignmentActor | null,
): Promise<void> {
  await pool.query(
    `UPDATE tt_lk_notifications SET read_at = NOW()
      WHERE user_id = $1::uuid AND read_at IS NULL AND event_type <> $2`,
    [userId, ADMIN_TASK_LK_EVENT],
  );
  if (
    assignmentActor &&
    ["manager", "coordinator", "director", "rop", "assistant"].includes(assignmentActor.role)
  ) {
    const inboxParams: unknown[] = [assignmentActor.id];
    const inboxWhere = buildAssignmentNotificationInboxWhere(assignmentActor, inboxParams);
    await pool.query(
      `UPDATE assistant_assignment_notifications n SET read_at = NOW()
        WHERE ${inboxWhere} AND n.read_at IS NULL`,
      inboxParams,
    );
  }
}

export function adminTaskSourceLabel(source: string): string {
  return (ADMIN_TASK_SOURCE_LABELS[source] ?? source) || "—";
}