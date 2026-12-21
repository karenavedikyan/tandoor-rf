import type { Pool } from "pg";
import { openApprovalInboxPendingWhereSql } from "./pending-approval-sql";

export const OPEN_APPROVAL_INBOX_FROM = `
  FROM ork_approval_approvers aa
  JOIN ork_approvals a ON a.id = aa.approval_id
  JOIN ork_claims c ON c.id = a.claim_id
`;

/** Notification/act row fields from shared inbox SQL. */
export async function listOpenApprovalInboxRows(
  pool: Pool,
  userId: string,
): Promise<
  Array<{
    claim_id: string;
    claim_no: string;
    client_name: string;
    approval_id: string;
    action_title: string | null;
    question: string | null;
    created_at: Date;
  }>
> {
  const r = await pool.query<{
    claim_id: string;
    claim_no: string;
    client_name: string;
    approval_id: string;
    action_title: string | null;
    question: string | null;
    created_at: Date;
  }>(
    `SELECT a.id::text AS approval_id, a.question, a.created_at,
            c.id::text AS claim_id, c.claim_no, c.client_name,
            aa_act.title AS action_title
       ${OPEN_APPROVAL_INBOX_FROM}
       LEFT JOIN ork_approval_actions aa_act ON aa_act.code = a.action_code
      WHERE ${openApprovalInboxPendingWhereSql(1)}
      ORDER BY a.due_at NULLS LAST, a.created_at`,
    [userId],
  );
  return r.rows;
}

/** Full inbox row for ОРК «Согласования» screen (lk-router `inboxFor`). */
export async function listOpenApprovalInboxForLkScreen(pool: Pool, userId: string) {
  return pool.query(
    `SELECT a.id, a.stage, a.question, a.options, a.amount::float8 AS amount, a.due_at, a.created_at, a.priority,
            a.draft_kind, a.draft_text, a.rules_applied, (a.test_mode OR c.test_mode) AS test_mode,
            c.id::text AS claim_id, c.claim_no, c.b24_task_id::text, c.client_name, c.category, c.claim_type,
            c.fields->>'product' AS product,
            aa.reason, a.awaiting_second,
            (SELECT COUNT(*)::int FROM ork_approval_approvers x WHERE x.approval_id=a.id AND x.approver_slot=2) AS has_second,
            (SELECT u.full_name FROM ork_approval_approvers s JOIN users u ON u.id = s.user_id
              WHERE s.approval_id = a.id AND s.approver_slot = 2 AND s.decision IS NULL LIMIT 1) AS second_approver_name,
            (SELECT COUNT(*)::int FROM ork_approval_approvers x WHERE x.approval_id=a.id) AS approvers_total,
            (SELECT COUNT(*)::int FROM ork_approval_approvers x WHERE x.approval_id=a.id AND x.decision='ok') AS approvers_ok
       ${OPEN_APPROVAL_INBOX_FROM}
      WHERE ${openApprovalInboxPendingWhereSql(1)}
      ORDER BY a.due_at NULLS LAST, a.created_at`,
    [userId],
  );
}

export async function countDistinctOpenApprovalClaimsForUser(pool: Pool, userId: string): Promise<number> {
  return countDistinctOpenApprovalClaimsExcluding(pool, userId, []);
}

export async function countDistinctOpenApprovalClaimsExcluding(
  pool: Pool,
  userId: string,
  excludedClaimIds: string[],
): Promise<number> {
  const params: unknown[] = [userId];
  let extra = "";
  if (excludedClaimIds.length > 0) {
    params.push(excludedClaimIds);
    extra = ` AND NOT (c.id = ANY($${params.length}::uuid[]))`;
  }
  const r = await pool.query<{ n: string }>(
    `SELECT COUNT(DISTINCT c.id)::text AS n
       ${OPEN_APPROVAL_INBOX_FROM}
      WHERE ${openApprovalInboxPendingWhereSql(1)}${extra}`,
    params,
  );
  return Number(r.rows[0]?.n ?? 0);
}