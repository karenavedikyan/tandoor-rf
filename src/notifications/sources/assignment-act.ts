import type { Pool } from "pg";
import { pendingAssignmentReviews } from "../../access/assignment-reviews";
import type { AssignmentActor } from "../../access/assignments";
import type { UnifiedNotificationRow } from "../types";
import { assignmentActId } from "../ids";

function assignmentSubtitle(delegationId: string, assistantName: string): string {
  const short = delegationId.slice(0, 8);
  return `Назначение №${short} · ${assistantName}`;
}

function assignmentHref(delegationId: string, review?: boolean): string {
  if (review) return `/access?review=${encodeURIComponent(delegationId)}`;
  return `/access?assignment=${encodeURIComponent(delegationId)}`;
}

export async function listAssignmentActItems(
  pool: Pool,
  actor: AssignmentActor,
): Promise<UnifiedNotificationRow[]> {
  const rows: UnifiedNotificationRow[] = [];

  if (actor.role === "coordinator") {
    const pending = await pool.query<{
      id: string;
      assistant_name: string;
      updated_at: Date;
    }>(
      `SELECT d.id::text, a.full_name AS assistant_name, d.updated_at
         FROM delegations d
         JOIN users a ON a.id = d.assistant_user_id
        WHERE (d.status = 'pending_approval' OR EXISTS (
          SELECT 1 FROM delegation_change_requests r
           WHERE r.delegation_id = d.id AND r.status = 'pending_approval'
        ))
        ORDER BY d.updated_at DESC
        LIMIT 50`,
    );
    for (const d of pending.rows) {
      rows.push({
        id: assignmentActId(d.id, "coordinator"),
        source: "assignment",
        kind: "assignment",
        title: "Согласовать заявку на доступ",
        subtitle: assignmentSubtitle(d.id, d.assistant_name),
        at: d.updated_at.toISOString(),
        href: assignmentHref(d.id),
        state: "act",
        done: false,
      });
    }
  }

  if (actor.role === "manager") {
    const reviews = await pendingAssignmentReviews(actor);
    const reviewCount = Number(reviews.count ?? 0);
    const reviewAssignmentId = reviews.assignmentId ? String(reviews.assignmentId) : null;
    if (reviewCount > 0 && reviewAssignmentId) {
      const d = await pool.query<{ assistant_name: string; ends_at: Date }>(
        `SELECT a.full_name AS assistant_name, d.ends_at FROM delegations d
          JOIN users a ON a.id = d.assistant_user_id WHERE d.id = $1::uuid`,
        [reviewAssignmentId],
      );
      const dueRaw = reviews.nextDueAt ?? d.rows[0]?.ends_at;
      const at =
        dueRaw instanceof Date
          ? dueRaw.toISOString()
          : typeof dueRaw === "string"
            ? dueRaw
            : new Date().toISOString();
      rows.push({
        id: assignmentActId(reviewAssignmentId, "review"),
        source: "assignment",
        kind: "review",
        title: "Оценить ассистента",
        subtitle: assignmentSubtitle(reviewAssignmentId, d.rows[0]?.assistant_name ?? ""),
        at,
        href: assignmentHref(reviewAssignmentId, true),
        state: "act",
        done: false,
      });
    }
    const returned = await pool.query<{ id: string; assistant_name: string; updated_at: Date }>(
      `SELECT d.id::text, a.full_name AS assistant_name, d.updated_at
         FROM delegations d
         JOIN users a ON a.id = d.assistant_user_id
        WHERE d.delegator_user_id = $1::uuid AND d.status = 'draft' AND d.workflow_state = 'returned'
        ORDER BY d.updated_at DESC LIMIT 20`,
      [actor.id],
    );
    for (const d of returned.rows) {
      rows.push({
        id: assignmentActId(d.id, "returned"),
        source: "assignment",
        kind: "assignment",
        title: "Уточнить заявку на доступ",
        subtitle: assignmentSubtitle(d.id, d.assistant_name),
        at: d.updated_at.toISOString(),
        href: assignmentHref(d.id),
        state: "act",
        done: false,
      });
    }
  }

  return rows;
}

export async function countAssignmentActItemsLight(pool: Pool, actor: AssignmentActor): Promise<number> {
  let n = 0;
  if (actor.role === "coordinator") {
    const pending = await pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n
         FROM delegations d
        WHERE d.status = 'pending_approval' OR EXISTS (
          SELECT 1 FROM delegation_change_requests r
           WHERE r.delegation_id = d.id AND r.status = 'pending_approval'
        )`,
    );
    n += Number(pending.rows[0]?.n ?? 0);
  }
  if (actor.role === "manager") {
    const reviews = await pendingAssignmentReviews(actor);
    if (Number(reviews.count ?? 0) > 0 && reviews.assignmentId) n += 1;
    const returned = await pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM delegations d
        WHERE d.delegator_user_id = $1::uuid AND d.status = 'draft' AND d.workflow_state = 'returned'`,
      [actor.id],
    );
    n += Number(returned.rows[0]?.n ?? 0);
  }
  return n;
}