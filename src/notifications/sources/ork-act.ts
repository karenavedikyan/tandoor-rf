import type { Pool } from "pg";
import { loadOrkActor, type OrkActor } from "../../ork/access";
import { canViewClaim } from "../../ork/claim-access";
import { enrichClaimDrafts, firstDraftNeedingAction } from "../../ork/claim-draft-state";
import { draftKindLabel } from "../../ork/format";
import {
  listDistinctOpenAgentQuestionClaimIds,
  listOpenAgentQuestionsForActor,
} from "../../ork/agent-questions-lk";
import {
  countDistinctOpenApprovalClaimsExcluding,
  listOpenApprovalInboxRows,
  OPEN_APPROVAL_INBOX_FROM,
} from "../../ork/open-approval-inbox";
import { openApprovalInboxPendingWhereSql, userHasOpenApprovalOnClaimSql } from "../../ork/pending-approval-sql";
import type { UnifiedNotificationRow } from "../types";
import { orkClaimActId } from "../ids";

function claimSubtitle(claimNo: string, clientName: string): string {
  return `Рекламация №${claimNo} · ${clientName || "—"}`;
}

function claimHref(claimId: string): string {
  return `/ork/claims/${claimId}`;
}

function dedupeOrkActByClaim(rows: UnifiedNotificationRow[]): UnifiedNotificationRow[] {
  const byClaim = new Map<string, UnifiedNotificationRow>();
  for (const r of rows) {
    const claimId = /ork:act:([^:]+):/.exec(r.id)?.[1];
    if (!claimId) continue;
    if (!byClaim.has(claimId)) byClaim.set(claimId, r);
  }
  return [...byClaim.values()].slice(0, 100);
}

function canEditClaimDrafts(actor: OrkActor): boolean {
  if (actor.lkRole === "admin" || actor.isAdmin) return true;
  return actor.isOrkParticipant;
}

async function listDraftActRows(pool: Pool, actor: OrkActor): Promise<UnifiedNotificationRow[]> {
  if (!canEditClaimDrafts(actor)) return [];
  const r = await pool.query<{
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
        AND c.manual_by IS NULL
        AND jsonb_array_length(COALESCE(c.drafts, '[]'::jsonb)) > 0
        AND (${userHasOpenApprovalOnClaimSql("c.id", 1)} OR c.responsible_user_id = $1::uuid)
      ORDER BY c.updated_at DESC
      LIMIT 30`,
    [actor.userId],
  );
  if (!r.rows.length) return [];
  const claimIds = r.rows.map((row) => row.id);
  const approvals = await pool.query<{
    claim_id: string;
    id: string;
    action_code: string;
    status: string;
    draft_kind: string | null;
    draft_text: string | null;
  }>(
    `SELECT claim_id::text, id, action_code, status, draft_kind, draft_text
       FROM ork_approvals
      WHERE claim_id = ANY($1::uuid[])
      ORDER BY created_at`,
    [claimIds],
  );
  const approvalsByClaim = new Map<string, typeof approvals.rows>();
  for (const row of approvals.rows) {
    const list = approvalsByClaim.get(row.claim_id) ?? [];
    list.push(row);
    approvalsByClaim.set(row.claim_id, list);
  }

  const rows: UnifiedNotificationRow[] = [];
  for (const row of r.rows) {
    const claim = {
      id: row.id,
      lk_client_guid: row.lk_client_guid,
      manager_b24_id: row.manager_b24_id,
    };
    if (!(await canViewClaim(pool, actor, claim))) continue;
    const drafts = (row.drafts ?? []) as Array<{ kind: string; text: string }>;
    const approvalRows = approvalsByClaim.get(row.id) ?? [];
    const enriched = enrichClaimDrafts(drafts, approvalRows as never, row.draft_decisions as never);
    const pending = firstDraftNeedingAction(enriched);
    if (!pending || pending.linked_approval_id) continue;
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
  return rows;
}

async function countDraftActClaims(pool: Pool, actor: OrkActor, excluded: Set<string>): Promise<number> {
  if (!canEditClaimDrafts(actor)) return 0;
  const r = await pool.query<{
    id: string;
    lk_client_guid: string | null;
    manager_b24_id: string | null;
    drafts: unknown;
    draft_decisions: unknown;
  }>(
    `SELECT c.id::text, c.lk_client_guid::text, c.manager_b24_id::text, c.drafts, c.draft_decisions
       FROM ork_claims c
      WHERE c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL
        AND c.manual_by IS NULL
        AND jsonb_array_length(COALESCE(c.drafts, '[]'::jsonb)) > 0
        AND (${userHasOpenApprovalOnClaimSql("c.id", 1)} OR c.responsible_user_id = $1::uuid)
      ORDER BY c.updated_at DESC
      LIMIT 30`,
    [actor.userId],
  );
  if (!r.rows.length) return 0;
  const claimIds = r.rows.map((row) => row.id);
  const approvals = await pool.query<{
    claim_id: string;
    id: string;
    action_code: string;
    status: string;
    draft_kind: string | null;
    draft_text: string | null;
  }>(
    `SELECT claim_id::text, id, action_code, status, draft_kind, draft_text
       FROM ork_approvals
      WHERE claim_id = ANY($1::uuid[])
      ORDER BY created_at`,
    [claimIds],
  );
  const approvalsByClaim = new Map<string, typeof approvals.rows>();
  for (const row of approvals.rows) {
    const list = approvalsByClaim.get(row.claim_id) ?? [];
    list.push(row);
    approvalsByClaim.set(row.claim_id, list);
  }
  let n = 0;
  for (const row of r.rows) {
    if (excluded.has(row.id)) continue;
    const claim = {
      id: row.id,
      lk_client_guid: row.lk_client_guid,
      manager_b24_id: row.manager_b24_id,
    };
    if (!(await canViewClaim(pool, actor, claim))) continue;
    const drafts = (row.drafts ?? []) as Array<{ kind: string; text: string }>;
    const approvalRows = approvalsByClaim.get(row.id) ?? [];
    const enriched = enrichClaimDrafts(drafts, approvalRows as never, row.draft_decisions as never);
    const pending = firstDraftNeedingAction(enriched);
    if (!pending || pending.linked_approval_id) continue;
    n += 1;
  }
  return n;
}

async function distinctExpertActClaimIds(
  pool: Pool,
  userId: string,
  excluded: Set<string>,
): Promise<string[]> {
  const params: unknown[] = [userId];
  let extra = "";
  if (excluded.size > 0) {
    params.push([...excluded]);
    extra = ` AND NOT (c.id = ANY($${params.length}::uuid[]))`;
  }
  const r = await pool.query<{ id: string }>(
    `SELECT DISTINCT c.id::text AS id
       FROM ork_claim_expert_requests r
       JOIN ork_claims c ON c.id = r.claim_id
      WHERE r.closed_at IS NULL AND r.expert_user_id = $1::uuid
        AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL${extra}`,
    params,
  );
  return r.rows.map((row) => row.id);
}

export async function countOrkActItemsLight(pool: Pool, userId: string): Promise<number> {
  const actor = await loadOrkActor(pool, userId);
  if (!actor) return 0;
  const excluded = new Set<string>();
  let total = 0;

  for (const id of await listDistinctOpenAgentQuestionClaimIds(pool, actor)) {
    excluded.add(id);
    total += 1;
  }

  const approvalCount = await countDistinctOpenApprovalClaimsExcluding(pool, userId, [...excluded]);
  total += approvalCount;
  if (approvalCount > 0) {
    const params: unknown[] = [userId];
    let extra = "";
    if (excluded.size > 0) {
      params.push([...excluded]);
      extra = ` AND NOT (c.id = ANY($${params.length}::uuid[]))`;
    }
    const apprIds = await pool.query<{ id: string }>(
      `SELECT DISTINCT c.id::text AS id
         ${OPEN_APPROVAL_INBOX_FROM}
        WHERE ${openApprovalInboxPendingWhereSql(1)}${extra}`,
      params,
    );
    for (const row of apprIds.rows) excluded.add(row.id);
  }

  const expertIds = await distinctExpertActClaimIds(pool, userId, excluded);
  total += expertIds.length;
  for (const id of expertIds) excluded.add(id);

  total += await countDraftActClaims(pool, actor, excluded);
  return total;
}

export async function listOrkActItems(pool: Pool, userId: string): Promise<UnifiedNotificationRow[]> {
  const actor = await loadOrkActor(pool, userId);
  if (!actor) return [];

  const questionClaims = new Set<string>();
  const rows: UnifiedNotificationRow[] = [];

  const questions = await listOpenAgentQuestionsForActor(pool, actor);
  for (const q of questions) {
    questionClaims.add(q.claim_id);
    const title =
      q.kind === "client_text" ? "Выбрать текст для клиента" : "Ответить на вопрос агента";
    rows.push({
      id: orkClaimActId(q.claim_id, `question:${q.question_id}`),
      source: "ork",
      kind: q.kind === "client_text" ? "client_text" : "decision",
      title,
      subtitle: claimSubtitle(q.claim_no, q.client_name),
      at: q.created_at,
      href: claimHref(q.claim_id),
      state: "act",
      done: false,
    });
  }

  const approvals = await listOpenApprovalInboxRows(pool, userId);
  for (const a of approvals) {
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
    questionClaims.add(a.claim_id);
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
    questionClaims.add(ex.claim_id);
  }

  for (const draft of await listDraftActRows(pool, actor)) {
    const claimId = /ork:act:([^:]+):/.exec(draft.id)?.[1];
    if (claimId && questionClaims.has(claimId)) continue;
    rows.push(draft);
  }

  return dedupeOrkActByClaim(rows);
}