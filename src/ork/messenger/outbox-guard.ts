import type { PoolClient } from "pg";

/** Skip deferred messenger delivery when the approver already answered or the request closed. */
export async function orkApprovalMessengerStillDue(
  client: PoolClient,
  approvalId: string,
  approverUserId: string,
): Promise<boolean> {
  const r = await client.query<{ status: string; decision: string | null; closed: boolean }>(
    `SELECT a.status, aa.decision, aa.closed_without_decision AS closed
       FROM ork_approvals a
       JOIN ork_approval_approvers aa ON aa.approval_id = a.id AND aa.user_id = $2::uuid
      WHERE a.id = $1`,
    [approvalId, approverUserId],
  );
  const row = r.rows[0];
  if (!row) return false;
  if (row.status !== "pending") return false;
  if (row.decision !== null || row.closed) return false;
  return true;
}

export async function orkAgentQuestionMessengerStillDue(
  client: PoolClient,
  questionId: string,
  addresseeUserId: string,
): Promise<boolean> {
  const r = await client.query<{ status: string; addressee_user_id: string }>(
    `SELECT status, addressee_user_id::text FROM ork_agent_questions WHERE id = $1`,
    [questionId],
  );
  const row = r.rows[0];
  if (!row) return false;
  if (row.status !== "open") return false;
  if (row.addressee_user_id !== addresseeUserId) {
    const dep = await client.query(
      `SELECT 1 FROM user_work_settings ws
        WHERE ws.user_id = $1::uuid AND ws.absent AND ws.deputy_user_id = $2::uuid`,
      [row.addressee_user_id, addresseeUserId],
    );
    if (!dep.rowCount) return false;
  }
  return true;
}