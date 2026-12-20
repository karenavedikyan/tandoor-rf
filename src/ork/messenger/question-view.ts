import type { Pool, PoolClient } from "pg";
import type { AgentQuestionOption } from "../validate";

type Db = Pool | PoolClient;

export type OrkAgentQuestionView = {
  id: string;
  claim_id: string;
  stage: string;
  agent_code: string | null;
  kind: "decision" | "client_text";
  question: string;
  options: AgentQuestionOption[];
  status: string;
  test_mode: boolean;
  claim_no: string;
  b24_task_id: string;
  client_name: string;
  category: string | null;
  claim_type: string | null;
  addressee_user_id: string;
  addressee_name: string;
};

export async function loadOrkAgentQuestionView(db: Db, questionId: string): Promise<OrkAgentQuestionView | null> {
  const r = await db.query<{
    id: string;
    claim_id: string;
    stage: string;
    agent_code: string | null;
    kind: "decision" | "client_text";
    question: string;
    options: AgentQuestionOption[];
    status: string;
    test_mode: boolean;
    claim_no: string;
    b24_task_id: string;
    client_name: string;
    category: string | null;
    claim_type: string | null;
    addressee_user_id: string;
    addressee_name: string;
  }>(
    `SELECT q.id, q.claim_id::text, q.stage, q.agent_code, q.kind, q.question, q.options, q.status, q.test_mode,
            c.claim_no, c.b24_task_id::text, c.client_name, c.category, c.claim_type,
            q.addressee_user_id::text, u.full_name AS addressee_name
       FROM ork_agent_questions q
       JOIN ork_claims c ON c.id = q.claim_id
       JOIN users u ON u.id = q.addressee_user_id
      WHERE q.id = $1`,
    [questionId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return { ...row, options: row.options ?? [] };
}