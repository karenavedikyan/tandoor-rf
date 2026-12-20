/** Open agent question for LK user (addressee or deputy). */
export function userHasOpenAgentQuestionOnClaimSql(claimIdSql: string, userParam: number): string {
  return `EXISTS (
    SELECT 1 FROM ork_agent_questions q
    WHERE q.claim_id = ${claimIdSql}
      AND q.status = 'open'
      AND (
        q.addressee_user_id = $${userParam}::uuid OR EXISTS (
          SELECT 1 FROM user_work_settings ws
          WHERE ws.user_id = q.addressee_user_id AND ws.absent AND ws.deputy_user_id = $${userParam}::uuid
        )
      )
  )`;
}

export const COUNT_OPEN_AGENT_QUESTIONS_FOR_USER_SQL = `
  SELECT COUNT(*)::text AS n FROM ork_agent_questions q
  JOIN ork_claims c ON c.id = q.claim_id
  WHERE q.status = 'open'
    AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL
    AND (
      q.addressee_user_id = $1::uuid OR EXISTS (
        SELECT 1 FROM user_work_settings ws
        WHERE ws.user_id = q.addressee_user_id AND ws.absent AND ws.deputy_user_id = $1::uuid
      )
    )
`;