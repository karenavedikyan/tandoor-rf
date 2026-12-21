import type { Pool } from "pg";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { draftKindLabel, draftKindPhrase, toMskIso } from "./format";
import { OrkError } from "./errors";
import { OrkValidationError } from "./validate";
import { withTx } from "./service";
import type { OrkActor } from "./access";
import { assertClaimHumanMutationAllowed } from "./claim-lifecycle";
import { canActOnDraftHandoff } from "./claim-draft-handoff";

export type DraftUiStatus =
  | "draft"
  | "pending"
  | "awaiting_second"
  | "agreed"
  | "edited"
  | "rejected";

export type EnrichedDraft = {
  kind: string;
  text: string;
  status: DraftUiStatus;
  linked_approval_id: string | null;
  final_text: string | null;
};

export function syncDraftDecisionsAfterAgentDrafts(
  priorDrafts: Array<{ kind: string; text: string }>,
  nextDrafts: Array<{ kind: string; text: string }>,
  decisions: Record<string, { source_text?: string; status?: string }>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...decisions };
  const priorByKind = new Map(priorDrafts.map((d) => [d.kind, d.text]));
  for (const d of nextDrafts) {
    const prevText = priorByKind.get(d.kind);
    const rec = out[d.kind] as { source_text?: string; status?: string } | undefined;
    if (prevText !== undefined && prevText !== d.text) {
      delete out[d.kind];
    } else if (rec?.source_text && rec.source_text !== d.text) {
      delete out[d.kind];
    }
  }
  return out;
}

export type ClaimDraftApprovalLink = {
  id: string;
  draft_kind: string | null;
  status: string;
  draft_text: string | null;
  decision?: string | null;
  approvers: Array<{ decision: string | null; edited_draft_text?: string | null }>;
};

function draftTextMatchesApproval(approvalDraftText: string | null, draftText: string): boolean {
  return (approvalDraftText ?? draftText) === draftText;
}

function findLinkedApproval(
  approvals: ClaimDraftApprovalLink[],
  kind: string,
  draftText: string,
  status: "pending" | "decided",
): ClaimDraftApprovalLink | null {
  for (const a of approvals) {
    if (a.draft_kind !== kind || a.status !== status) continue;
    if (!draftTextMatchesApproval(a.draft_text, draftText)) continue;
    return a;
  }
  return null;
}

function finalEditedTextFromApprovers(approvers: ClaimDraftApprovalLink["approvers"]): string | null {
  for (let i = approvers.length - 1; i >= 0; i -= 1) {
    const t = approvers[i]?.edited_draft_text;
    if (t !== null && t !== undefined && t !== "") return t;
  }
  return null;
}

export function enrichedStatusFromDecidedApproval(
  approval: ClaimDraftApprovalLink,
  draftText: string,
): Pick<EnrichedDraft, "status" | "final_text"> {
  const baseline = approval.draft_text ?? draftText;
  const edited = finalEditedTextFromApprovers(approval.approvers);
  const hasEditedBody = edited !== null && edited !== baseline;
  const decision = approval.decision;
  if (decision === "no") {
    return { status: "rejected", final_text: null };
  }
  if (decision === "edit" || hasEditedBody) {
    return { status: "edited", final_text: edited ?? baseline };
  }
  if (decision === "ok") {
    return { status: "agreed", final_text: edited ?? draftText };
  }
  return { status: "draft", final_text: null };
}

export function enrichClaimDrafts(
  drafts: Array<{ kind: string; text: string }>,
  draftDecisions: Record<string, { status: string; final_text?: string }>,
  approvals: ClaimDraftApprovalLink[],
): EnrichedDraft[] {
  return (drafts || []).map((d) => {
    const linked = findLinkedApproval(approvals, d.kind, d.text, "pending");
    if (linked) {
      const decided = linked.approvers.filter((a) => a.decision).length;
      const all = linked.approvers.length;
      let status: DraftUiStatus = "pending";
      if (all > 1 && decided > 0 && decided < all) status = "awaiting_second";
      return {
        kind: d.kind,
        text: linked.draft_text || d.text,
        status,
        linked_approval_id: linked.id,
        final_text: null,
      };
    }
    const dec = draftDecisions[d.kind];
    if (dec?.status === "agreed") {
      return { kind: d.kind, text: d.text, status: "agreed", linked_approval_id: null, final_text: dec.final_text ?? d.text };
    }
    if (dec?.status === "edited") {
      return { kind: d.kind, text: d.text, status: "edited", linked_approval_id: null, final_text: dec.final_text ?? d.text };
    }
    if (dec?.status === "rejected") {
      return { kind: d.kind, text: d.text, status: "rejected", linked_approval_id: null, final_text: null };
    }
    const resolved = findLinkedApproval(approvals, d.kind, d.text, "decided");
    if (resolved) {
      const fromApproval = enrichedStatusFromDecidedApproval(resolved, d.text);
      if (fromApproval.status !== "draft") {
        return { kind: d.kind, text: d.text, linked_approval_id: null, ...fromApproval };
      }
    }
    return { kind: d.kind, text: d.text, status: "draft", linked_approval_id: null, final_text: null };
  });
}

export function firstDraftNeedingAction(
  enriched: EnrichedDraft[],
  assigneeKinds?: ReadonlySet<string>,
): EnrichedDraft | null {
  if (assigneeKinds && assigneeKinds.size === 0) return null;
  for (const d of enriched) {
    if (d.status === "draft") {
      if (!assigneeKinds || assigneeKinds.has(d.kind)) return d;
      continue;
    }
    if (d.status === "pending" || d.status === "awaiting_second") return null;
  }
  return enriched.find((d) => d.status === "draft" && (!assigneeKinds || assigneeKinds.has(d.kind))) ?? null;
}

export async function decideUnlinkedDraft(
  pool: Pool,
  claimId: string,
  kind: string,
  actor: OrkActor,
  decision: "agreed" | "edited",
  editedText: string | null,
): Promise<{ message: string; outboxId: number | null }> {
  const actorUserId = actor.userId;
  const actorName = actor.fullName;
  return withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const handoff = await canActOnDraftHandoff(db, claimId, kind, actor);
    if (!handoff.canDecide) {
      throw new OrkError(403, "FORBIDDEN", "Нет прав согласовать этот черновик.");
    }
    const claim = await db.query<{
      b24_task_id: string;
      claim_no: string;
      test_mode: boolean;
      drafts: Array<{ kind: string; text: string }>;
      draft_decisions: Record<string, unknown>;
    }>(
      `SELECT b24_task_id::text, claim_no, test_mode, drafts, draft_decisions
         FROM ork_claims WHERE id = $1::uuid FOR UPDATE`,
      [claimId],
    );
    const row = claim.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const draft = (row.drafts || []).find((d) => d.kind === kind);
    if (!draft) throw new OrkError(404, "NOT_FOUND", "Черновик не найден.");
    const pendingApr = await db.query(
      `SELECT 1 FROM ork_approvals WHERE claim_id = $1::uuid AND draft_kind = $2 AND status = 'pending' LIMIT 1`,
      [claimId, kind],
    );
    if ((pendingApr.rowCount ?? 0) > 0) {
      throw new OrkError(409, "USE_APPROVAL", "Черновик связан с согласованием — решите через согласование.");
    }
  const finalText = decision === "edited" ? (editedText?.trim() || "") : draft.text;
    if (decision === "edited" && !finalText) throw new OrkValidationError("Укажите текст с правкой.");
    const decisions = { ...(row.draft_decisions || {}) };
    decisions[kind] = {
      status: decision,
      source_text: draft.text,
      final_text: finalText,
      decided_by: actorUserId,
      decided_at: new Date().toISOString(),
    };
    await db.query(`UPDATE ork_claims SET draft_decisions = $2::jsonb, updated_at = NOW() WHERE id = $1::uuid`, [
      claimId,
      JSON.stringify(decisions),
    ]);
    const phrase = draftKindPhrase(kind);
    const eventText = decision === "agreed" ? `Согласован черновик: ${phrase}` : `Согласован с правкой: ${phrase}`;
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'draft_decided', $2, $3::uuid, $4, $5::jsonb)`,
      [claimId, eventText, actorUserId, actorName, JSON.stringify({ kind, decision, final_text: finalText })],
    );
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId("draft", claimId, kind, decision), "claim.draft_decided", {
      event: "claim.draft_decided",
      claim_b24_task_id: Number(row.b24_task_id),
      claim_no: row.claim_no,
      test_mode: row.test_mode,
      draft_kind: kind,
      decision,
      final_text: finalText,
      author: { name: actorName, user_id: actorUserId },
      updated_at: toMskIso(new Date()),
    });
    const label = draftKindLabel(kind);
    const message =
      decision === "agreed"
        ? `№${row.claim_no}: черновик «${label}» согласован.`
        : `№${row.claim_no}: черновик «${label}» согласован с правкой.`;
    return { message, outboxId };
  }).then((r) => {
    deliverSoon(pool, r.outboxId);
    return r;
  });
}