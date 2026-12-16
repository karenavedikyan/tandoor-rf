import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export type OrkApprovalView = {
  id: string;
  claim_id: string;
  stage: string;
  agent_code: string | null;
  question: string;
  options: string[];
  amount: string | null;
  due_at: Date | null;
  status: string;
  decision: string | null;
  test_mode: boolean;
  claim_no: string;
  b24_task_id: string;
  client_name: string;
  category: string | null;
  claim_type: string | null;
  product: string | null;
  rules_applied: string[];
};

export async function loadOrkApprovalView(db: Db, approvalId: string): Promise<OrkApprovalView | null> {
  const r = await db.query<OrkApprovalView>(
    `SELECT a.id, a.claim_id::text, a.stage, a.agent_code, a.question, a.options, a.amount::text, a.due_at, a.status, a.decision,
            a.test_mode, c.claim_no, c.b24_task_id::text, c.client_name, c.category, c.claim_type,
            c.fields->>'product' AS product, a.rules_applied
       FROM ork_approvals a JOIN ork_claims c ON c.id = a.claim_id WHERE a.id = $1`,
    [approvalId],
  );
  return r.rows[0] ?? null;
}