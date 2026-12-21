import type { Pool } from "pg";
import { loadOrkConfig } from "../../ork/config";
import { adminTaskLkUrl } from "../../admin-tasks/messenger/presentation";
import type { UnifiedNotificationRow } from "../types";
import { earlierDoneId } from "../ids";

export async function listEarlierDoneItems(pool: Pool, userId: string): Promise<UnifiedNotificationRow[]> {
  const since = new Date(Date.now() - 7 * 86400000);
  const origin = loadOrkConfig().publicOrigin;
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
      title: `${r.decision === "ok" ? "Согласовано" : "Отклонено"}: ${label}`,
      subtitle: `Рекламация №${r.claim_no} · ${r.client_name}`,
      at: r.decided_at.toISOString(),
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
      subtitle: `Задача администратору · ${r.source}`,
      at: r.done_at.toISOString(),
      href: adminTaskLkUrl(origin, r.id),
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

  rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return rows.slice(0, 20);
}