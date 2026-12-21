import type { Pool } from "pg";
import { loadOrkActor, type OrkActor } from "../../ork/access";
import { canViewClaim } from "../../ork/claim-access";
import { enrichClaimDrafts, firstDraftNeedingAction } from "../../ork/claim-draft-state";
import { draftKindLabel } from "../../ork/format";
import { listOpenAgentQuestionsForActor } from "../../ork/agent-questions-lk";
import type { UnifiedNotificationRow } from "../types";
import { orkClaimActId } from "../ids";

function claimSubtitle(claimNo: string, clientName: string): string {
  return `Рекламация №${claimNo} · ${clientName || "—"}`;
}

function claimHref(claimId: string): string {
  return `/ork/claims/${claimId}`;
}

export async function listOrkActItems(pool: Pool, userId: string): Promise<UnifiedNotificationRow[]> {
  const actor = await loadOrkActor(pool, userId);
  if (!actor) return [];

  const questionClaims = new Set<string>();
  const rows: UnifiedNotificationRow[] = [];
  const now = new Date().toISOString();

  const questions = await listOpenAgentQuestionsForActor(pool, actor);
  for (const q of questions) {
    questionClaims.add(q.claim_id);
    const claimRow = await pool.query<{ client_name: string }>(
      `SELECT client_name FROM ork_claims WHERE id = $1::uuid`,
      [q.claim_id],
    );
    const clientName = claimRow.rows[0]?.client_name ?? "";
    const title =
      q.kind === "client_text" ? "Выбрать текст для клиента" : "Ответить на вопрос агента";
    rows.push({
      id: orkClaimActId(q.claim_id, `question:${q.question_id}`),
      source: "ork",
      kind: q.kind === "client_text" ? "client_text" : "decision",
      title,
      subtitle: claimSubtitle(q.claim_no, clientName),
      at: now,
      href: claimHref(q.claim_id),
      state: "act",
      done: false,
    });
  }

  const approvals = await pool.query<{
    claim_id: string;
    claim_no: string;
    client_name: string;
    approval_id: string;
    action_title: string | null;
    question: string | null;
    created_at: Date;
  }>(
    `SELECT c.id::text AS claim_id, c.claim_no, c.client_name, a.id AS approval_id,
            aa_act.title AS action_title, a.question, a.created_at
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
      ORDER BY a.created_at DESC
      LIMIT 100`,
    [userId],
  );
  for (const a of approvals.rows) {
    if (questionClaims.has(a.claim_id)) continue;
    const label = a.action_title || a.question || "Согласование";
    rows.push({
      id: orkClaimActId(a.claim_id, `approval:${a.approval_id}`),
      source: "ork",
      kind: "approval",
      title: `Согласовать: ${label}`,
      subtitle: claimSubtitle(a.claim_no, a.client_name),
      at: a.created_at.toISOString(),
      href: claimHref(a.claim_id),
      state: "act",
      done: false,
    });
  }

  const experts = await pool.query<{
    id: string;
    claim_id: string;
    claim_no: string;
    client_name: string;
    requested_at: Date;
  }>(
    `SELECT r.id::text, c.id::text AS claim_id, c.claim_no, c.client_name, r.requested_at
       FROM ork_claim_expert_requests r
       JOIN ork_claims c ON c.id = r.claim_id
      WHERE r.closed_at IS NULL AND r.expert_user_id = $1::uuid
        AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL
      ORDER BY r.requested_at DESC
      LIMIT 50`,
    [userId],
  );
  for (const ex of experts.rows) {
    if (questionClaims.has(ex.claim_id)) continue;
    rows.push({
      id: orkClaimActId(ex.claim_id, `expert:${ex.id}`),
      source: "ork",
      kind: "expert",
      title: "Ответить на запрос ОРК",
      subtitle: claimSubtitle(ex.claim_no, ex.client_name),
      at: ex.requested_at.toISOString(),
      href: claimHref(ex.claim_id),
      state: "act",
      done: false,
    });
  }

  const draftClaims = await pool.query<{
    id: string;
    claim_no: string;
    client_name: string;
    lk_client_guid: string | null;
    manager_b24_id: string | null;
    drafts: unknown;
    draft_decisions: unknown;
    updated_at: Date;
  }>(
    `SELECT c.id::text, c.claim_no, c.client_name, c.lk_client_guid::text, c.manager_b24_id::text,
            c.drafts, c.draft_decisions, c.updated_at
       FROM ork_claims c
      WHERE c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL
        AND jsonb_array_length(COALESCE(c.drafts, '[]'::jsonb)) > 0
      ORDER BY c.updated_at DESC
      LIMIT 80`,
  );
  for (const row of draftClaims.rows) {
    if (questionClaims.has(row.id)) continue;
    const claim = {
      id: row.id,
      lk_client_guid: row.lk_client_guid,
      manager_b24_id: row.manager_b24_id,
    };
    if (!(await canViewClaim(pool, actor, claim))) continue;
    const drafts = (row.drafts ?? []) as Array<{ kind: string; text: string }>;
    const approvalRows = await pool.query(
      `SELECT id, action_code, status, draft_kind, draft_text FROM ork_approvals WHERE claim_id = $1::uuid ORDER BY created_at`,
      [row.id],
    );
    const enriched = enrichClaimDrafts(drafts, approvalRows.rows as never, row.draft_decisions as never);
    const pending = firstDraftNeedingAction(enriched);
    if (!pending || pending.linked_approval_id) continue;
  if (!(await canEditClaimDrafts(pool, actor, row.id))) continue;
    rows.push({
      id: orkClaimActId(row.id, `draft:${pending.kind}`),
      source: "ork",
      kind: "draft",
      title: `Согласовать: ${draftKindLabel(pending.kind)}`,
      subtitle: claimSubtitle(row.claim_no, row.client_name),
      at: row.updated_at.toISOString(),
      href: claimHref(row.id),
      state: "act",
      done: false,
    });
  }

  const byClaim = new Map<string, UnifiedNotificationRow>();
  for (const r of rows) {
    const claimId = /ork:act:([^:]+):/.exec(r.id)?.[1];
    if (!claimId) continue;
    if (!byClaim.has(claimId)) byClaim.set(claimId, r);
  }
  return [...byClaim.values()].slice(0, 100);
}

async function canEditClaimDrafts(pool: Pool, actor: OrkActor, claimId: string): Promise<boolean> {
  if (actor.lkRole === "admin" || actor.isAdmin) return true;
  if (!actor.isOrkParticipant) return false;
  const r = await pool.query(
    `SELECT 1 FROM ork_claims c WHERE c.id = $1::uuid AND c.manual_by IS NULL AND c.closed_at IS NULL`,
    [claimId],
  );
  return (r.rowCount ?? 0) > 0;
}