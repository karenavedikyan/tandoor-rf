import type { Pool } from "pg";
import { adminTaskSourceLabel } from "./stored";
import type { UnifiedNotificationRow } from "../types";
import { earlierDoneId } from "../ids";

function approvalDecisionTitle(decision: string, label: string): string {
  if (decision === "ok") return `Согласовано: ${label}`;
  if (decision === "edit") return `Возвращено на правку: ${label}`;
  return `Отклонено: ${label}`;
}

export async function listEarlierDoneItems(pool: Pool, userId: string): Promise<UnifiedNotificationRow[]> {
  const since = new Date(Date.now() - 7 * 86400000);
  const rows: UnifiedNotificationRow[] = [];

  const answered = await pool.query<{
    claim_id: string;
    claim_no: string;
    client_name: string;
    answered_at: Date;
    kind: string;
  }>(
    `SELECT c.id::text AS claim_id, c.claim_no, c.client_name, q.answered_at, q.kind
       FROM ork_agent_questions q
       JOIN ork_claims c ON c.id = q.claim_id
      WHERE q.status = 'answered' AND q.answered_by_user_id = $1::uuid AND q.answered_at >= $2
      ORDER BY q.answered_at DESC LIMIT 30`,
    [userId, since],
  );
  for (const r of answered.rows) {
    rows.push({
      id: earlierDoneId("ork", `aq:${r.claim_id}:${r.answered_at.toISOString()}`),
      source: "ork",
      kind: r.kind === "client_text" ? "client_text" : "decision",
      title: r.kind === "client_text" ? "Выбран текст для клиента" : "Ответ на вопрос агента",
      subtitle: `Рекламация №${r.claim_no} · ${r.client_name}`,
      at: r.answered_at.toISOString(),
      href: `/ork/claims/${r.claim_id}`,
      state: "old",
      done: true,
    });
  }

  const decided = await pool.query<{
    claim_id: string;
    claim_no: string;
    client_name: string;
    decided_at: Date;
    action_title: string | null;
    decision: string;
  }>(
    `SELECT c.id::text AS claim_id, c.claim_no, c.client_name, aa.decided_at, act.title AS action_title, aa.decision
       FROM ork_approval_approvers aa
       JOIN ork_approvals a ON a.id = aa.approval_id
       JOIN ork_claims c ON c.id = a.claim_id
       LEFT JOIN ork_approval_actions act ON act.code = a.action_code
      WHERE aa.user_id = $1::uuid AND aa.decision IS NOT NULL AND aa.decided_at >= $2
      ORDER BY aa.decided_at DESC LIMIT 30`,
    [userId, since],
  );
  for (const r of decided.rows) {
    const label = r.action_title || "Согласование";
    rows.push({
      id: earlierDoneId("ork", `ap:${r.claim_id}:${r.decided_at.toISOString()}`),
      source: "ork",
      kind: "approval",
      title: approvalDecisionTitle(r.decision, label),
      subtitle: `Рекламация №${r.claim_no} · ${r.client_name}`,
      at: r.decided_at.toISOString(),
      href: `/ork/claims/${r.claim_id}`,
      state: "old",
      done: true,
    });
  }

  const draftDone = await pool.query<{
    claim_id: string;
    claim_no: string;
    client_name: string;
    created_at: Date;
    text: string;
  }>(
    `SELECT c.id::text AS claim_id, c.claim_no, c.client_name, e.created_at, e.text
       FROM ork_claim_events e
       JOIN ork_claims c ON c.id = e.claim_id
      WHERE e.kind = 'draft_decided' AND e.actor_user_id = $1::uuid AND e.created_at >= $2
      ORDER BY e.created_at DESC LIMIT 20`,
    [userId, since],
  );
  for (const r of draftDone.rows) {
    rows.push({
      id: earlierDoneId("ork", `dr:${r.claim_id}:${r.created_at.toISOString()}`),
      source: "ork",
      kind: "draft",
      title: r.text,
      subtitle: `Рекламация №${r.claim_no} · ${r.client_name}`,
      at: r.created_at.toISOString(),
      href: `/ork/claims/${r.claim_id}`,
      state: "old",
      done: true,
    });
  }

  const expert = await pool.query<{
    claim_id: string;
    claim_no: string;
    client_name: string;
    closed_at: Date;
  }>(
    `SELECT c.id::text AS claim_id, c.claim_no, c.client_name, r.closed_at
       FROM ork_claim_expert_requests r
       JOIN ork_claims c ON c.id = r.claim_id
      WHERE r.expert_user_id = $1::uuid AND r.closed_at IS NOT NULL AND r.closed_at >= $2
      ORDER BY r.closed_at DESC LIMIT 20`,
    [userId, since],
  );
  for (const r of expert.rows) {
    rows.push({
      id: earlierDoneId("ork", `ex:${r.claim_id}`),
      source: "ork",
      kind: "expert",
      title: "Ответ на запрос ОРК",
      subtitle: `Рекламация №${r.claim_no} · ${r.client_name}`,
      at: r.closed_at.toISOString(),
      href: `/ork/claims/${r.claim_id}`,
      state: "old",
      done: true,
    });
  }

  const adminDone = await pool.query<{ id: string; title: string; source: string; done_at: Date }>(
    `SELECT id::text, title, source, done_at FROM admin_tasks
      WHERE done_by = $1::uuid AND status = 'done' AND done_at >= $2
      ORDER BY done_at DESC LIMIT 20`,
    [userId, since],
  );
  for (const r of adminDone.rows) {
    rows.push({
      id: earlierDoneId("admin", r.id),
      source: "admin_task",
      kind: "admin_task",
      title: r.title,
      subtitle: `Задача администратору · ${adminTaskSourceLabel(r.source)}`,
      at: r.done_at.toISOString(),
      href: `/admin/tasks?task=${encodeURIComponent(r.id)}`,
      state: "old",
      done: true,
    });
  }

  const reviews = await pool.query<{
    delegation_id: string;
    submitted_at: Date;
    assistant_name: string;
  }>(
    `SELECT r.delegation_id::text, r.submitted_at, a.full_name AS assistant_name
       FROM assistant_assignment_reviews r
       JOIN delegations d ON d.id = r.delegation_id
       JOIN users a ON a.id = d.assistant_user_id
      WHERE r.manager_user_id = $1::uuid AND r.submitted_at >= $2
      ORDER BY r.submitted_at DESC LIMIT 20`,
    [userId, since],
  );
  for (const r of reviews.rows) {
    rows.push({
      id: earlierDoneId("assign", r.delegation_id),
      source: "assignment",
      kind: "review",
      title: "Оценка поставлена",
      subtitle: `Назначение №${r.delegation_id.slice(0, 8)} · ${r.assistant_name}`,
      at: r.submitted_at.toISOString(),
      href: `/access?review=${encodeURIComponent(r.delegation_id)}`,
      state: "old",
      done: true,
    });
  }

  const roaApprovals = await pool.query<{
    delegation_id: string;
    changed_at: Date;
    assistant_name: string;
    change_type: string;
  }>(
    `SELECT h.delegation_id::text, h.changed_at, a.full_name AS assistant_name, h.change_type
       FROM delegation_change_history h
       JOIN delegations d ON d.id = h.delegation_id
       JOIN users a ON a.id = d.assistant_user_id
      WHERE h.changed_by_user_id = $1::uuid
        AND h.change_type IN ('approve', 'approve_change', 'reject', 'return')
        AND h.changed_at >= $2
      ORDER BY h.changed_at DESC LIMIT 20`,
    [userId, since],
  );
  for (const r of roaApprovals.rows) {
    const title =
      r.change_type === "approve" || r.change_type === "approve_change"
        ? "Заявка на доступ согласована"
        : r.change_type === "return"
          ? "Заявка возвращена на уточнение"
          : "Заявка на доступ отклонена";
    rows.push({
      id: earlierDoneId("assign", `roa:${r.delegation_id}:${r.changed_at.toISOString()}`),
      source: "assignment",
      kind: "assignment",
      title,
      subtitle: `Назначение №${r.delegation_id.slice(0, 8)} · ${r.assistant_name}`,
      at: r.changed_at.toISOString(),
      href: `/access?assignment=${encodeURIComponent(r.delegation_id)}`,
      state: "old",
      done: true,
    });
  }

  const ttMoves = await pool.query<{
    public_code: string;
    item_title: string;
    occurred_at: Date;
    note: string;
  }>(
    `SELECT t.public_code, t.item_title, tl.occurred_at, tl.note
       FROM tt_transfer_timeline tl
       JOIN tt_transfers t ON t.id = tl.transfer_id
      WHERE tl.actor_user_id = $1::uuid AND tl.occurred_at >= $2
        AND (tl.note ILIKE '%Подтверждено%' OR tl.note ILIKE '%передач%' OR tl.note ILIKE '%Доставлено%')
      ORDER BY tl.occurred_at DESC LIMIT 25`,
    [userId, since],
  );
  for (const r of ttMoves.rows) {
    rows.push({
      id: earlierDoneId("tt", `${r.public_code}:${r.occurred_at.toISOString()}`),
      source: "tan_tracker",
      kind: "transfer",
      title: r.note,
      subtitle: `Тан-трекер · «${r.item_title || "Передача"}»`,
      at: r.occurred_at.toISOString(),
      href: `/tan-tracker#?tt_screen=detail&tt_id=${encodeURIComponent(r.public_code)}`,
      state: "old",
      done: true,
    });
  }

  rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return rows.slice(0, 20);
}