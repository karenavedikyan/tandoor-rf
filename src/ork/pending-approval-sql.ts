/** Open approver row for LK user (direct or deputy), same rules as inbox «Ждут меня». */
export function userHasOpenApprovalOnClaimSql(claimIdSql: string, userParam: number): string {
  return `EXISTS (
    SELECT 1 FROM ork_approval_approvers aa
    JOIN ork_approvals a ON a.id = aa.approval_id
    WHERE a.claim_id = ${claimIdSql}
      AND a.status = 'pending'
      AND aa.decision IS NULL
      AND NOT aa.closed_without_decision
      AND (
        aa.user_id = $${userParam}::uuid OR EXISTS (
          SELECT 1 FROM user_work_settings ws
          WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $${userParam}::uuid
        )
      )
  )`;
}

export const COUNT_OPEN_APPROVALS_FOR_USER_SQL = `
  SELECT COUNT(*)::text AS n FROM ork_approval_approvers aa
  JOIN ork_approvals a ON a.id = aa.approval_id
  JOIN ork_claims c ON c.id = a.claim_id
  WHERE aa.decision IS NULL AND NOT aa.closed_without_decision AND a.status = 'pending'
    AND c.archived_at IS NULL AND c.deleted_at IS NULL
    AND (aa.user_id = $1::uuid OR EXISTS (
      SELECT 1 FROM user_work_settings ws
      WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $1::uuid
    ))
`;