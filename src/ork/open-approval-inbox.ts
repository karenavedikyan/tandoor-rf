import type { Pool } from "pg";

/** Open approver rows for LK user (direct or deputy) — same rules as ОРК inbox «Ждут меня». */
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
       FROM ork_approval_approvers aa
       JOIN ork_approvals a ON a.id = aa.approval_id
       JOIN ork_claims c ON c.id = a.claim_id
       LEFT JOIN ork_approval_actions aa_act ON aa_act.code = a.action_code
      WHERE aa.decision IS NULL AND NOT aa.closed_without_decision AND a.status = 'pending'
        AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL
        AND (aa.user_id = $1::uuid OR EXISTS (
          SELECT 1 FROM user_work_settings ws
          WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $1::uuid
        ))
      ORDER BY a.due_at NULLS LAST, a.created_at`,
    [userId],
  );
  return r.rows;
}

export async function countOpenApprovalInboxForUser(pool: Pool, userId: string): Promise<number> {
  const r = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n
       FROM ork_approval_approvers aa
       JOIN ork_approvals a ON a.id = aa.approval_id
       JOIN ork_claims c ON c.id = a.claim_id
      WHERE aa.decision IS NULL AND NOT aa.closed_without_decision AND a.status = 'pending'
        AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL
        AND (aa.user_id = $1::uuid OR EXISTS (
          SELECT 1 FROM user_work_settings ws
          WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $1::uuid
        ))`,
    [userId],
  );
  return Number(r.rows[0]?.n ?? 0);
}