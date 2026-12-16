import type { Pool, PoolClient } from "pg";
import { srvFieldsForAgent, srvPaymentHint } from "./srv";
import { loadOpenExpertRequest } from "./claim-human-actions";
import { enrichClaimDrafts, type EnrichedDraft } from "./claim-draft-state";

type Db = Pool | PoolClient;

export type ClaimExecutorSnapshot = {
  payment_hint: boolean;
  srv: Record<string, unknown> | null;
  responsible: { user_id: string; name: string } | null;
  open_expert_request: {
    id: string;
    expert_user_id: string;
    expert_name: string;
    question_text: string;
    requested_at: string;
    answered: boolean;
  } | null;
  drafts: EnrichedDraft[];
};

export async function loadClaimAgentSnapshot(db: Db, claimId: string): Promise<ClaimExecutorSnapshot> {
  const r = await db.query<{
    category: string | null;
    closed_at: Date | null;
    srv_contractor_id: string | null;
    srv_contractor_name: string;
    srv_act_reference: string;
    srv_act_status: string;
    srv_contractor_responsibility: string;
    srv_recommendation: string;
    responsible_user_id: string | null;
    responsible_name: string | null;
    drafts: Array<{ kind: string; text: string }>;
    draft_decisions: Record<string, { status: string; final_text?: string }>;
  }>(
    `SELECT c.category, c.closed_at, c.srv_contractor_id::text, c.srv_contractor_name, c.srv_act_reference,
            c.srv_act_status, c.srv_contractor_responsibility, c.srv_recommendation,
            c.responsible_user_id::text, ru.full_name AS responsible_name,
            c.drafts, c.draft_decisions
       FROM ork_claims c
       LEFT JOIN users ru ON ru.id = c.responsible_user_id
      WHERE c.id = $1::uuid`,
    [claimId],
  );
  const row = r.rows[0];
  if (!row) {
    return { payment_hint: false, srv: null, responsible: null, open_expert_request: null, drafts: [] };
  }
  const payment_hint = srvPaymentHint(row);
  const srv = srvFieldsForAgent({
    category: row.category,
    srv_contractor_id: row.srv_contractor_id,
    srv_contractor_name: row.srv_contractor_name,
    srv_act_reference: row.srv_act_reference,
    srv_act_status: row.srv_act_status as never,
    srv_contractor_responsibility: row.srv_contractor_responsibility as never,
    srv_recommendation: row.srv_recommendation as never,
  });
  const responsible = row.responsible_user_id
    ? { user_id: row.responsible_user_id, name: row.responsible_name ?? "" }
    : null;
  const open = await loadOpenExpertRequest(db, claimId);
  const approvals = await db.query<{
    id: string;
    draft_kind: string | null;
    status: string;
    draft_text: string | null;
    decision: string | null;
    approvers: Array<{ decision: string | null; edited_draft_text: string | null }>;
  }>(
    `SELECT a.id, a.draft_kind, a.status, a.draft_text, a.decision,
            COALESCE((SELECT json_agg(json_build_object('decision', aa.decision, 'edited_draft_text', aa.edited_draft_text)
                      ORDER BY aa.created_at)
                      FROM ork_approval_approvers aa WHERE aa.approval_id = a.id), '[]'::json) AS approvers
       FROM ork_approvals a WHERE a.claim_id = $1::uuid ORDER BY a.created_at DESC`,
    [claimId],
  );
  const drafts = enrichClaimDrafts(row.drafts || [], row.draft_decisions || {}, approvals.rows);
  return {
    payment_hint,
    srv,
    responsible,
    open_expert_request: open
      ? {
          id: open.id,
          expert_user_id: open.expert_user_id,
          expert_name: open.expert_name,
          question_text: open.question_text,
          requested_at: open.requested_at.toISOString(),
          answered: false,
        }
      : null,
    drafts,
  };
}