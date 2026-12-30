import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import { onOrkApprovalOverdueResolved } from "../admin-tasks/hooks";
import { attemptAgentDelivery, buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { writeOrkAudit } from "./audit";
import { loadOrkConfig } from "./config";
import { redactPersonalData, shortPersonName, toMskIso, toMskShort } from "./format";
import { resolveTanbotMaxMessageApi } from "./messenger/tanbot-message-api";
import { loadTanbotMaxStage2Config } from "../tanbot-max/stage2-config";
import { listMessengerAccounts } from "../tanbot/messenger-accounts";
import { apiApproverRole } from "./approver-role";
import { maybeSendAdminCopy } from "./admin-copy";
import { detectAutoApprovalNone, insertAutoDecidedApproval } from "./approval-auto";
import { aggregateDualDecision, approverReasonForDb, mapStageToActionCode, resolveApprovers } from "./approval-resolve";
import { enqueueApprovalMessengerDeliveries } from "./messenger/delivery";
import { editApprovalMessengerDeliveries } from "./messenger/edit-deliveries";
import { attachClaimClientGuid } from "./claim-client";
import { ensureAgentKnown, loadOrkAgentTitleCatalog } from "./agents-catalog";
import { loadUiManagedAgentCodes } from "../agent-chat/ork-team-sync";
import { OrkError } from "./errors";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";
import { maybeNotifyProjectExperts } from "./expert-inform";
import { srvPaymentHint } from "./srv";
import { syncDraftDecisionsAfterAgentDrafts } from "./claim-draft-state";
import { patchClaimStageByHuman, addClaimCommentWithCategory, type ClaimHumanField } from "./claim-human-actions";
import { assertClaimAllowsApprovalMutation } from "./claim-lifecycle";
import type { OrkActor } from "./access";
import { assertAgentMayWriteByTaskId, assertAgentMayWriteClaim } from "./claim-manual-lead";
import { loadOrkExecutorMeta, type OrkExecutorKind } from "./executor";
import { applyAgentMetaToFields } from "./claim-agent-fields";
import { formatOrkStageAgentLine, orkStageTitle } from "./stage-catalog";
import { OrkValidationError, type ApprovalInput, type ClaimInput } from "./validate";
export { OrkError } from "./errors";

type Db = Pool | PoolClient;

export async function withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function throwIfPgLockConflict(error: unknown): never {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: string }).code) : "";
  if (code === "40P01" || code === "40001") {
    throw new OrkError(409, "CONFLICT", "Запрос обрабатывается параллельно. Повторите действие.");
  }
  throw error;
}

export type ApprovalFinalizeFromDecisions = {
  decision: "ok" | "no" | "edit";
  decidedByName: string;
  decidedByUserId: string;
  decidedAt: Date;
};

/** Close a pending approval using decisions already recorded (route sync when nobody is left to wait). */
export async function finalizePendingApprovalFromDecisions(
  db: Db,
  approvalId: string,
): Promise<ApprovalFinalizeFromDecisions | null> {
  const approvalRes = await db.query<{
    claim_id: string;
    stage: string;
    test_mode: boolean;
    status: string;
  }>(`SELECT claim_id::text, stage, test_mode, status FROM ork_approvals WHERE id=$1`, [approvalId]);
  const approval = approvalRes.rows[0];
  if (!approval || approval.status !== "pending") return null;

  const pendingAfter = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
      WHERE approval_id=$1 AND decision IS NULL AND closed_without_decision = FALSE`,
    [approvalId],
  );
  if (Number(pendingAfter.rows[0]?.n ?? 0) > 0) return null;

  const decisions = await db.query<{ approver_slot: number; decision: string }>(
    `SELECT approver_slot, decision FROM ork_approval_approvers
      WHERE approval_id=$1 AND decision IS NOT NULL ORDER BY approver_slot, decided_at`,
    [approvalId],
  );
  if (!decisions.rows.length) return null;

  const slotSet = new Set(decisions.rows.map((r) => r.approver_slot));
  const allOk = [...slotSet].every((s) => decisions.rows.some((d) => d.approver_slot === s && d.decision === "ok"));
  const anyNo = decisions.rows.some((d) => d.decision === "no");
  const anyEdit = decisions.rows.some((d) => d.decision === "edit");

  let finalDecision: "ok" | "no" | "edit";
  if (anyNo) finalDecision = "no";
  else if (anyEdit) finalDecision = "edit";
  else if (allOk && slotSet.size > 0) finalDecision = "ok";
  else {
    finalDecision = aggregateDualDecision(
      decisions.rows.map((r) => ({ slot: r.approver_slot, decision: r.decision as "ok" | "no" | "edit" })),
    );
  }

  const now = await db.query<{ now: Date }>("SELECT NOW() AS now");
  const decidedAt = now.rows[0]!.now;

  const lastDecider = await db.query<{
    user_id: string;
    full_name: string;
    effective_b24_user_id: string | null;
    ork_role: string | null;
    user_role: string;
    channel: string;
    comment: string | null;
  }>(
    `SELECT aa.user_id::text, u.full_name, ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id, aa.ork_role, u.role AS user_role, aa.channel, aa.comment
       FROM ork_approval_approvers aa
       JOIN users u ON u.id = aa.user_id
       LEFT JOIN ork_profiles p ON p.user_id = aa.user_id AND p.active
      WHERE aa.approval_id=$1 AND aa.decision IS NOT NULL
      ORDER BY aa.decided_at DESC
      LIMIT 1`,
    [approvalId],
  );
  const decider = lastDecider.rows[0];
  if (!decider) return null;

  await db.query(
    `UPDATE ork_approvals SET status='decided', decision=$2, decided_at=$3, awaiting_second=FALSE, updated_at=NOW() WHERE id=$1`,
    [approvalId, finalDecision, decidedAt],
  );
  await db.query(`DELETE FROM ork_approval_pending_replies WHERE approval_id=$1`, [approvalId]);
  await onOrkApprovalOverdueResolved(db, approvalId);

  await db.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_user_id, actor_label, payload)
     VALUES ($1::uuid, 'approval_decision', $2, $3, $4::uuid, $5, $6::jsonb)`,
    [
      approval.claim_id,
      decider.comment ?? "",
      approvalId,
      decider.user_id,
      decider.full_name,
      JSON.stringify({
        decision: finalDecision,
        channel: decider.channel || "lk",
        final: true,
        draft_edited: false,
        via_route_sync: true,
      }),
    ],
  );

  const claim = await db.query<{ b24_task_id: string; claim_no: string }>(
    "SELECT b24_task_id::text, claim_no FROM ork_claims WHERE id=$1::uuid",
    [approval.claim_id],
  );
  const all = await db.query<{
    full_name: string;
    effective_b24_user_id: string | null;
    ork_role: string | null;
    user_role: string;
    decision: string;
    comment: string | null;
    channel: string;
    decided_at: Date;
    edited_draft_text: string | null;
  }>(
    `SELECT u.full_name, ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id, aa.ork_role, u.role AS user_role,
            aa.decision, aa.comment, aa.channel, aa.decided_at, aa.edited_draft_text
       FROM ork_approval_approvers aa
       JOIN users u ON u.id=aa.user_id
       LEFT JOIN ork_profiles p ON p.user_id=aa.user_id AND p.active
      WHERE aa.approval_id=$1 AND aa.decision IS NOT NULL
      ORDER BY aa.decided_at`,
    [approvalId],
  );
  const lastEdited = [...all.rows].reverse().find((r) => r.edited_draft_text !== null)?.edited_draft_text ?? null;
  await enqueueAgentEvent(db, buildDeliveryId(approvalId, "decided"), "approval.decided", {
    event: "approval.decided",
    approval_id: approvalId,
    claim_b24_task_id: Number(claim.rows[0]!.b24_task_id),
    claim_no: claim.rows[0]!.claim_no,
    test_mode: approval.test_mode,
    stage: approval.stage,
    stage_title: orkStageTitle(approval.stage),
    decision: finalDecision,
    comment: decider.comment ?? "",
    edited_draft_text: lastEdited,
    decided_by: {
      name: decider.full_name,
      b24_id: decider.effective_b24_user_id ? Number(decider.effective_b24_user_id) : null,
      role: apiApproverRole(decider.ork_role, decider.user_role),
    },
    decided_at: toMskIso(decidedAt),
    channel: decider.channel || "lk",
    approvals: all.rows.map((r) => ({
      name: r.full_name,
      b24_id: r.effective_b24_user_id ? Number(r.effective_b24_user_id) : null,
      role: apiApproverRole(r.ork_role, r.user_role),
      decision: r.decision,
      comment: r.comment ?? "",
      channel: r.channel,
      decided_at: toMskIso(r.decided_at),
    })),
  });
  return {
    decision: finalDecision,
    decidedByName: decider.full_name,
    decidedByUserId: decider.user_id,
    decidedAt,
  };
}

export type OrkSettings = {
  thresholdRub: number;
  globalTestMode: boolean;
  slaClientReplyHours: number;
  slaMaterialsDays: number;
  slaDecisionDays: number;
  slaFactoryDays: number;
  executor: OrkExecutorKind;
  executorChangedAt: string | null;
  executorChangedBy: { id: string; fullName: string } | null;
};

export async function loadOrkSettings(db: Db): Promise<OrkSettings> {
  const r = await db.query<{
    second_approver_threshold_rub: string;
    global_test_mode: boolean;
    sla_client_reply_hours: number;
    sla_materials_days: number;
    sla_decision_days: number;
    sla_factory_days: number;
  }>(
    `SELECT second_approver_threshold_rub::text, global_test_mode,
            sla_client_reply_hours, sla_materials_days, sla_decision_days, sla_factory_days
       FROM ork_settings WHERE id = 1`,
  );
  const row = r.rows[0];
  const executorMeta = await loadOrkExecutorMeta(db);
  return {
    thresholdRub: row ? Number(row.second_approver_threshold_rub) : 20000,
    globalTestMode: row ? row.global_test_mode : true,
    slaClientReplyHours: row?.sla_client_reply_hours ?? 2,
    slaMaterialsDays: row?.sla_materials_days ?? 2,
    slaDecisionDays: row?.sla_decision_days ?? 1,
    slaFactoryDays: row?.sla_factory_days ?? 2,
    executor: executorMeta.executor,
    executorChangedAt: executorMeta.executorChangedAt,
    executorChangedBy: executorMeta.executorChangedBy,
  };
}

export function claimLkUrl(claimId: string): string {
  return `${loadOrkConfig().publicOrigin}/ork/claims/${claimId}`;
}

export { loadClaimAgentSnapshot } from "./claim-agent-snapshot";

function newApprovalId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(20);
  let out = "apr_";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

/* ------------------------------------------------------------------ claims */

export async function upsertClaim(pool: Pool, input: ClaimInput): Promise<{ claimId: string; created: boolean }> {
  await assertAgentMayWriteByTaskId(pool, input.b24TaskId);
  return withTx(pool, async (db) => {
    const settings = await loadOrkSettings(db);
    const testMode = input.testMode ?? settings.globalTestMode;
    const agentCode = input.currentAgentCode;
    const agentStatus = input.agentStatus ?? "";
    const agentStatusLabel = input.agentStatusLabelSet ? (input.agentStatusLabel ?? "") : "";
    if (agentCode) {
      const fromBlock = input.agentBlocks.find((b) => b.agent === agentCode)?.title;
      await ensureAgentKnown(db, agentCode, fromBlock ?? undefined);
    }
    const existing = await db.query<{
      drafts: Array<{ kind: string; text: string }>;
      draft_decisions: Record<string, unknown>;
      fields: Record<string, unknown>;
      stage: string | null;
      closed_at: Date | null;
      claim_no: string;
      client_name: string;
      client_phone: string;
      client_inn: string;
      manager_name: string;
      manager_b24_id: number | null;
      category: string | null;
      test_mode: boolean;
      id: string;
      intake_flags: unknown;
      intake_no_data: unknown;
      agent_blocks: unknown;
    }>(
      `SELECT id::text, drafts, draft_decisions, fields, stage, closed_at, claim_no, client_name, client_inn, client_phone,
              manager_name, manager_b24_id, category, test_mode, intake_flags, intake_no_data, agent_blocks
         FROM ork_claims WHERE b24_task_id = $1 FOR UPDATE`,
      [input.b24TaskId],
    );
    const priorRow = existing.rows[0];
    let agentBlocks = input.agentBlocks;
    const managedCodes = await loadUiManagedAgentCodes(db);
    if (priorRow && managedCodes.size) {
      const priorBlocks = Array.isArray(priorRow.agent_blocks)
        ? (priorRow.agent_blocks as ClaimInput["agentBlocks"])
        : [];
      const merged = input.agentBlocks.filter((b) => !managedCodes.has(b.agent));
      for (const block of priorBlocks) {
        if (managedCodes.has(block.agent) && !merged.some((b) => b.agent === block.agent)) {
          merged.push(block);
        }
      }
      agentBlocks = merged;
    }
    const priorStage = priorRow?.stage ?? null;
    const nextStage = input.stage ?? priorStage;
    if (priorRow && priorStage === "P1" && nextStage && nextStage !== "P1") {
      const { assertIntakeCompleteForUpsert } = await import("./claim-upsert-intake");
      await assertIntakeCompleteForUpsert(db, priorRow.id, input, priorRow);
    }
    const priorFields = (existing.rows[0]?.fields ?? {}) as Record<string, unknown>;
    const clientName = input.client.name || priorRow?.client_name || "";
    const clientInn = input.client.inn || priorRow?.client_inn || "";
    const clientPhone = input.client.phone || priorRow?.client_phone || "";
    const managerName = input.manager.name || priorRow?.manager_name || "";
    const managerB24Id =
      input.manager.b24Id !== null && input.manager.b24Id !== undefined
        ? input.manager.b24Id
        : (priorRow?.manager_b24_id ?? null);
    const categoryVal = input.category || priorRow?.category || null;
    const mergedInputFields: Record<string, unknown> = { ...priorFields };
    const incoming = input.fields as Record<string, unknown>;
    for (const key of input.fieldsTouched) {
      mergedInputFields[key] = incoming[key] ?? null;
    }
    const fieldsJson = applyAgentMetaToFields(mergedInputFields, input.agentMetaPatch, input.clientExtPatch);
    const priorDrafts = existing.rows[0]?.drafts ?? [];
    const nextDraftDecisions = syncDraftDecisionsAfterAgentDrafts(
      priorDrafts,
      input.drafts,
      (existing.rows[0]?.draft_decisions ?? {}) as Record<string, { source_text?: string; status?: string }>,
    );
    const r = await db.query<{ id: string; inserted: boolean }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, b24_url, appeal_created_at, client_name, client_inn, client_phone,
          client_is_top, client_is_key, manager_name, manager_b24_id, fields, category, claim_type, stage, sla,
          amount_estimate, repeat_of, agent_blocks, drafts, test_mode, closed_at, current_agent_code, agent_status, agent_status_label)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16::jsonb,$17,$18::bigint[],$19::jsonb,$20::jsonb,$21,
               CASE WHEN $15 = 'P7' THEN NOW() ELSE NULL END, $22, $23, $24)
       ON CONFLICT (b24_task_id) DO UPDATE SET
          claim_no=EXCLUDED.claim_no, b24_url=EXCLUDED.b24_url, appeal_created_at=EXCLUDED.appeal_created_at,
          client_name=EXCLUDED.client_name, client_inn=EXCLUDED.client_inn, client_phone=EXCLUDED.client_phone,
          client_is_top=EXCLUDED.client_is_top, client_is_key=EXCLUDED.client_is_key, manager_name=EXCLUDED.manager_name,
          manager_b24_id=EXCLUDED.manager_b24_id, fields=EXCLUDED.fields, category=EXCLUDED.category,
          claim_type=EXCLUDED.claim_type, stage=COALESCE(EXCLUDED.stage, ork_claims.stage), sla=EXCLUDED.sla, amount_estimate=EXCLUDED.amount_estimate,
          repeat_of=EXCLUDED.repeat_of, agent_blocks=EXCLUDED.agent_blocks, drafts=EXCLUDED.drafts,
          test_mode=EXCLUDED.test_mode,
          current_agent_code = COALESCE(EXCLUDED.current_agent_code, ork_claims.current_agent_code),
          agent_status = CASE WHEN EXCLUDED.current_agent_code IS NOT NULL THEN EXCLUDED.agent_status ELSE ork_claims.agent_status END,
          agent_status_label = CASE WHEN EXCLUDED.current_agent_code IS NOT NULL THEN EXCLUDED.agent_status_label ELSE ork_claims.agent_status_label END,
          closed_at = CASE WHEN EXCLUDED.stage = 'P7' THEN COALESCE(ork_claims.closed_at, NOW()) ELSE NULL END,
          updated_at=NOW()
       RETURNING id::text, (xmax = 0) AS inserted`,
      [
        input.b24TaskId, input.claimNo, input.b24Url, input.appealCreatedAt, clientName, clientInn,
        clientPhone, input.client.isTop, input.client.isKey, managerName, managerB24Id,
        JSON.stringify(fieldsJson), categoryVal, input.type, input.stage, JSON.stringify(input.sla),
        input.amountEstimate, input.repeatOf, JSON.stringify(agentBlocks), JSON.stringify(input.drafts), testMode,
        agentCode, agentStatus, agentStatusLabel,
      ],
    );
    const row = r.rows[0]!;
    if (input.intakeFlagsReplace) {
      await db.query(`UPDATE ork_claims SET intake_flags = $2::jsonb, updated_at = NOW() WHERE id = $1::uuid`, [
        row.id,
        JSON.stringify(input.intakeFlags),
      ]);
    }
    if (input.waitingClientSet) {
      await db.query(`UPDATE ork_claims SET waiting_client = $2::jsonb, updated_at = NOW() WHERE id = $1::uuid`, [
        row.id,
        input.waitingClient ? JSON.stringify(input.waitingClient) : null,
      ]);
    }
    if (priorRow && priorStage && input.stage && priorStage !== input.stage) {
      if (input.agentStatusLabelSet) {
        await db.query(
          `UPDATE ork_claims SET waiting_client = NULL, agent_status_label = $2, updated_at = NOW() WHERE id = $1::uuid`,
          [row.id, input.agentStatusLabel ?? ""],
        );
      } else {
        await db.query(
          `UPDATE ork_claims SET waiting_client = NULL, agent_status_label = '', updated_at = NOW() WHERE id = $1::uuid`,
          [row.id],
        );
      }
    } else if (input.agentStatusLabelSet && !agentCode) {
      await db.query(`UPDATE ork_claims SET agent_status_label = $2, updated_at = NOW() WHERE id = $1::uuid`, [
        row.id,
        input.agentStatusLabel ?? "",
      ]);
    }
    if (JSON.stringify(priorDrafts) !== JSON.stringify(input.drafts)) {
      await db.query(`UPDATE ork_claims SET draft_decisions = $2::jsonb, updated_at = NOW() WHERE id = $1::uuid`, [
        row.id,
        JSON.stringify(nextDraftDecisions),
      ]);
    }
    if (input.srv) {
      await db.query(
        `UPDATE ork_claims SET
           srv_contractor_id = COALESCE($2::uuid, srv_contractor_id),
           srv_contractor_name = CASE WHEN $3 <> '' THEN $3 ELSE srv_contractor_name END,
           srv_act_reference = CASE WHEN $4 <> '' THEN $4 ELSE srv_act_reference END,
           srv_act_status = $5,
           srv_contractor_responsibility = $6,
           srv_recommendation = CASE WHEN $7 <> '' THEN $7 ELSE srv_recommendation END,
           updated_at = NOW()
         WHERE id = $1::uuid`,
        [
          row.id,
          input.srv.contractorId,
          input.srv.contractorName,
          input.srv.actReference,
          input.srv.actStatus,
          input.srv.contractorResponsibility,
          input.srv.recommendation,
        ],
      );
    }
    await attachClaimClientGuid(db, row.id, input.client.inn);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload, agent_code)
       VALUES ($1::uuid, 'claim_upsert', $2, 'ИИ-агент ОРК', $3::jsonb, $4)`,
      [row.id, row.inserted ? "Претензия создана агентом" : "Претензия обновлена агентом",
        JSON.stringify({ stage: input.stage }), input.currentAgentCode ?? null],
    );
    await maybeNotifyProjectExperts(db, {
      claimId: row.id,
      claimNo: input.claimNo,
      category: input.category,
      stage: input.stage,
      agentBlocks: input.agentBlocks,
      clientName: input.client.name,
      testMode,
      eventKey: `claim:${input.b24TaskId}:${row.inserted ? "created" : "updated"}`,
      summary: row.inserted ? "Новая претензия в ОРК." : "Претензия обновлена агентом.",
    });
    if (!row.inserted && priorRow && priorStage && priorStage !== input.stage) {
      const { notifyClaimLkFeedEvent } = await import("./claim-lk-notify");
      const afterClosed = await db.query<{ closed_at: Date | null }>(
        `SELECT closed_at FROM ork_claims WHERE id = $1::uuid`,
        [row.id],
      );
      const closedNow = afterClosed.rows[0]?.closed_at;
      const wasClosed = Boolean(priorRow.closed_at);
      if (closedNow && !wasClosed) {
        await notifyClaimLkFeedEvent(db, {
          claimId: row.id,
          claimNo: input.claimNo,
          clientName: input.client.name,
          testMode,
          kind: "closed",
          title: "Рекламация закрыта",
          actorUserId: null,
          idempotencyKey: `ork:claim:closed:${row.id}`,
          stageFeed: false,
        });
      } else if (!closedNow) {
        await notifyClaimLkFeedEvent(db, {
          claimId: row.id,
          claimNo: input.claimNo,
          clientName: input.client.name,
          testMode,
          kind: "stage_passed",
          title: `Этап ${priorStage} пройден`,
          actorUserId: null,
          idempotencyKey: `ork:claim:stage:${row.id}:${priorStage}->${input.stage}`,
          stageFeed: true,
          priorStage,
        });
      }
    }
    return { claimId: row.id, created: row.inserted };
  });
}

type ClaimRow = {
  id: string; b24_task_id: string; claim_no: string; client_name: string; client_is_top: boolean; client_is_key: boolean;
  stage: string | null; category: string | null; claim_type: string | null; fields: Record<string, unknown>;
  amount_estimate: string | null; repeat_of: string[]; test_mode: boolean; closed_at: Date | null; lk_client_guid: string | null;
};

async function findClaimByTask(db: Db, b24TaskId: number, lock = false): Promise<ClaimRow | null> {
  const r = await db.query<ClaimRow>(
    `SELECT id::text, b24_task_id::text, claim_no, client_name, client_is_top, client_is_key, stage, category, claim_type,
            fields, amount_estimate::text, repeat_of::text[], test_mode, closed_at, lk_client_guid::text
       FROM ork_claims WHERE b24_task_id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [b24TaskId],
  );
  return r.rows[0] ?? null;
}

export { loadOrkAgentTitleCatalog } from "./agents-catalog";

export async function addClaimLog(
  pool: Pool,
  b24TaskId: number,
  text: string,
  agentCode: string | null = null,
): Promise<{ eventId: number }> {
  await assertAgentMayWriteByTaskId(pool, b24TaskId);
  const claim = await findClaimByTask(pool, b24TaskId);
  if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  const payload = agentCode ? { agent_code: agentCode } : {};
  const r = await pool.query<{ id: string }>(
    `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload, agent_code)
     VALUES ($1::uuid, 'agent_log', $2, 'ИИ-агент ОРК', $3::jsonb, $4) RETURNING id::text`,
    [claim.id, text, JSON.stringify(payload), agentCode],
  );
  await maybeNotifyProjectExperts(pool, {
    claimId: claim.id,
    claimNo: claim.claim_no,
    category: claim.category,
    stage: claim.stage,
    clientName: claim.client_name,
    testMode: claim.test_mode,
    eventKey: `log:${r.rows[0]!.id}`,
    summary: text.slice(0, 300),
  });
  return { eventId: Number(r.rows[0]!.id) };
}

/* -------------------------------------------------------------- approvals */

type ApproverCandidate = { userId: string; orkRole: string; reason: "requested" | "threshold" | "top_key" | "repeat" | "stage" };

async function profilesByRoles(db: Db, roles: string[]): Promise<Array<{ user_id: string; ork_role: string }>> {
  if (!roles.length) return [];
  const r = await db.query<{ user_id: string; ork_role: string }>(
    `SELECT p.user_id::text, p.ork_role FROM ork_profiles p JOIN users u ON u.id = p.user_id
      WHERE p.active AND u.status = 'active' AND p.ork_role = ANY($1::text[]) ORDER BY p.created_at`,
    [roles],
  );
  return r.rows;
}

/** Second-approver rules (ТЗ п.6). Returns the reasons that require the sales head (РОП). */
export async function secondApproverReasons(
  db: Db,
  claim: ClaimRow,
  stage: string,
  amount: number | null,
  settings: OrkSettings,
): Promise<Array<"threshold" | "top_key" | "repeat" | "stage">> {
  const reasons: Array<"threshold" | "top_key" | "repeat" | "stage"> = [];
  if (amount !== null && amount >= settings.thresholdRub) reasons.push("threshold");
  if (claim.client_is_top || claim.client_is_key) reasons.push("top_key");
  if (claim.repeat_of.length > 0) reasons.push("repeat");
  return reasons;
}

export async function createApproval(pool: Pool, input: ApprovalInput): Promise<{ approvalId: string; status: "pending" | "decided" }> {
  if (input.section !== "ork" || input.objectType !== "claim") {
    throw new OrkError(422, "SECTION_UNSUPPORTED", "В релизе 1 поддерживаются только раздел ork и объект claim.");
  }
  const result = await withTx(pool, async (db) => {
    const claim = await findClaimByTask(db, input.claimB24TaskId, true);
    if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена. Сначала создайте её через PUT /claims.");
    await assertAgentMayWriteClaim(db, claim.id);
    if (claim.closed_at) throw new OrkError(409, "CLAIM_CLOSED", "Претензия закрыта.");
    const settings = await loadOrkSettings(db);
    const amount = input.amount ?? (claim.amount_estimate !== null ? Number(claim.amount_estimate) : null);
    const repeatHints = await secondApproverReasons(db, claim, input.stage, amount, settings);
    let actionCode = mapStageToActionCode(input.stage, claim.client_is_top, claim.client_is_key);
    if (claim.category === "SRV") {
      actionCode = input.stage === "P4" ? "SRV_P4" : "SRV_DECISION";
    }
    const autoNone = await detectAutoApprovalNone(db, {
      claimId: claim.id,
      category: claim.category,
      actionCode,
      stage: input.stage,
      clientGuid: claim.lk_client_guid,
      amount,
      thresholdRub: settings.thresholdRub,
      clientIsTop: claim.client_is_top,
      clientIsKey: claim.client_is_key,
      repeatReasons: repeatHints,
    });
  const resolved = autoNone
    ? []
    : await resolveApprovers(db, {
      claimId: claim.id,
      category: claim.category,
      actionCode,
      stage: input.stage,
      clientGuid: claim.lk_client_guid,
      amount,
      thresholdRub: settings.thresholdRub,
      clientIsTop: claim.client_is_top,
      clientIsKey: claim.client_is_key,
      repeatReasons: repeatHints,
    });
    if (!resolved.length && !autoNone) throw new OrkError(422, "APPROVER_NOT_FOUND", "Не найден согласующий по правилам.");
    if (autoNone) {
      const { approvalId } = await insertAutoDecidedApproval(db, {
        ...input,
        claimId: claim.id,
        claimNo: claim.claim_no,
        actionCode,
        testMode: claim.test_mode || settings.globalTestMode,
        amount,
      }, autoNone);
      return { approvalId, claimId: claim.id, testMode: claim.test_mode || settings.globalTestMode, question: input.question, stage: input.stage, claimNo: claim.claim_no, auto: true as const };
    }
    const slotRoles = new Map<number, string>();
    for (const c of resolved) {
      const apiRole = apiApproverRole(c.orkRole, c.lkRole);
      if (!slotRoles.has(c.slot)) slotRoles.set(c.slot, apiRole);
    }
    const requiredRoles = [...slotRoles.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
    const secondReasons = repeatHints.filter((r) => resolved.some((a) => a.slot === 2 && a.reason === r));
    const reasonSecond = secondReasons[0] ?? null;
    const rules: string[] = secondReasons.length ? secondReasons : [];
    const approvalId = newApprovalId();
    const testMode = claim.test_mode || settings.globalTestMode;
    await db.query(
      `INSERT INTO ork_approvals (id, claim_id, stage, agent_code, question, options, amount, draft_kind, draft_text, due_at, priority,
          requested_roles, rules_applied, test_mode, section, object_type, action_code, awaiting_second)
       VALUES ($1,$2::uuid,$3,$4,$5,$6::text[],$7,$8,$9,$10,$11,$12::text[],$13::text[],$14,$15,$16,$17,FALSE)`,
      [approvalId, claim.id, input.stage, input.agentCode, input.question, input.options, amount, input.draftKind, input.draftText,
        input.dueAt, input.priority, requiredRoles, rules, testMode, input.section, input.objectType, actionCode],
    );
    for (const c of resolved) {
      const prof = await db.query<{ ork_role: string | null; effective_b24_user_id: string | null }>(
        `SELECT p.ork_role, ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id
           FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active
          WHERE u.id = $1::uuid`,
        [c.userId],
      );
      if (!prof.rows[0]?.effective_b24_user_id) {
        throw new OrkError(422, "APPROVER_NOT_FOUND", "У согласующего нет активного ID Б24 в профиле ОРК.");
      }
      await db.query(
        `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason, approver_slot)
         VALUES ($1, $2::uuid, $3, $4, $5)`,
        [approvalId, c.userId, prof.rows[0].ork_role, approverReasonForDb(c.reason), c.slot],
      );
    }
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_label, payload)
       VALUES ($1::uuid, 'approval_created', $2, $3, 'ИИ-агент ОРК', $4::jsonb)`,
      [claim.id, input.question, approvalId, JSON.stringify({ stage: input.stage, actionCode, rules, approvers: resolved.length })],
    );
    return { approvalId, claimId: claim.id, testMode, question: input.question, stage: input.stage, claimNo: claim.claim_no, auto: false as const };
  });
  if ((result as { auto?: boolean }).auto) {
    deliverSoon(pool, null);
    return { approvalId: result.approvalId, status: "decided" };
  }
  await enqueueApprovalMessengerDeliveries(pool, result.approvalId);
  await maybeSendAdminCopy(pool, {
    kind: "approval_created",
    approvalId: result.approvalId,
    claimId: result.claimId,
    testMode: result.testMode,
      text: `Новое согласование · ${orkStageTitle(result.stage)} · №${result.claimNo}\n${result.question}`,
  });
  const claimRow = await findClaimByTask(pool, input.claimB24TaskId);
  if (claimRow) {
    await maybeNotifyProjectExperts(pool, {
      claimId: claimRow.id,
      claimNo: claimRow.claim_no,
      category: claimRow.category,
      stage: claimRow.stage,
      clientName: claimRow.client_name,
      testMode: result.testMode,
      eventKey: `approval:${result.approvalId}:created`,
      summary: `Новое согласование: ${result.question.slice(0, 280)}`,
    });
  }
  return { approvalId: result.approvalId, status: "pending" };
}

/* --------------------------------------------------------------- decisions */

export type DecisionInput = {
  approvalId: string;
  userId: string;
  decision: "ok" | "no" | "edit";
  comment: string;
  editedDraftText: string | null;
  channel: "max" | "telegram" | "lk";
  actingUserId?: string;
  actorLabel?: string | null;
};

export type DecisionResult =
  | { kind: "final"; decision: "ok" | "no" | "edit"; outboxId: number | null; decidedAt: Date; decidedByName: string; closedPeerIds: string[] }
  | { kind: "partial"; decidedAt: Date; decidedByName: string; closedPeerIds: string[] }
  | { kind: "already_decided" }
  | { kind: "closed"; status: string }
  | { kind: "not_approver" }
  | { kind: "not_found" }
  | { kind: "reassigned" };

export async function recordDecision(pool: Pool, input: DecisionInput): Promise<DecisionResult> {
  let result: DecisionResult;
  try {
    result = await withTx<DecisionResult>(pool, async (db) => {
    const head = await db.query<{ claim_id: string }>(
      `SELECT claim_id::text FROM ork_approvals WHERE id=$1`,
      [input.approvalId],
    );
    if (!head.rows[0]) return { kind: "not_found" };
    await db.query(`SELECT 1 FROM ork_claims WHERE id=$1::uuid FOR UPDATE`, [head.rows[0].claim_id]);
    const ar = await db.query<{ id: string; claim_id: string; status: string; options: string[]; stage: string; test_mode: boolean; draft_text: string | null }>(
      `SELECT id, claim_id::text, status, options, stage, test_mode, draft_text FROM ork_approvals WHERE id=$1 FOR UPDATE`,
      [input.approvalId],
    );
    const approval = ar.rows[0];
    if (!approval) return { kind: "not_found" };
    await assertClaimAllowsApprovalMutation(db, approval.claim_id);
    if (approval.status !== "pending") return { kind: "closed", status: approval.status };
    const actorId = input.actingUserId ?? input.userId;
    const me = await db.query<{ user_id: string; decision: string | null; ork_role: string }>(
      `SELECT aa.user_id::text AS user_id, aa.decision, aa.ork_role FROM ork_approval_approvers aa
        WHERE aa.approval_id=$1 AND NOT aa.closed_without_decision AND (
          aa.user_id=$2::uuid OR EXISTS (
            SELECT 1 FROM user_work_settings ws
            WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $2::uuid
          )
        )
        ORDER BY CASE WHEN aa.user_id=$2::uuid THEN 0 ELSE 1 END, aa.approver_slot
        LIMIT 1`,
      [input.approvalId, actorId],
    );
    const mine = me.rows[0];
    if (!mine) {
      const removed = await db.query<{ closed_note: string | null }>(
        `SELECT closed_note FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND closed_without_decision`,
        [input.approvalId, actorId],
      );
      if (removed.rowCount) {
        const note = removed.rows[0]?.closed_note ?? "";
        if (note.startsWith("Ответил")) return { kind: "already_decided" };
        return { kind: "reassigned" };
      }
      return { kind: "not_approver" };
    }
    const approverUserId = mine.user_id;
    if (mine.decision) return { kind: "already_decided" };
    if (!approval.options.includes(input.decision)) throw new OrkError(422, "OPTION_NOT_ALLOWED", "Этот вариант решения недоступен.");
    const edited = input.editedDraftText !== null && input.editedDraftText !== (approval.draft_text ?? "") ? input.editedDraftText : null;
    const now = await db.query<{ now: Date }>("SELECT NOW() AS now");
    const decidedAt = now.rows[0]!.now;
    await db.query(
      `UPDATE ork_approval_approvers SET decision=$3, comment=$4, edited_draft_text=$5, channel=$6, decided_at=$7
        WHERE approval_id=$1 AND user_id=$2::uuid`,
      [input.approvalId, approverUserId, input.decision, input.comment || null, edited, input.channel, decidedAt],
    );
    const pending = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND decision IS NULL AND NOT closed_without_decision`,
      [input.approvalId],
    );
    const eventActorId = input.actingUserId ?? approverUserId;
    const user = await db.query<{ full_name: string; effective_b24_user_id: string | null; role: string }>(
      `SELECT u.full_name, u.role, ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id
         FROM users u LEFT JOIN ork_profiles p ON p.user_id=u.id AND p.active WHERE u.id=$1::uuid`,
      [eventActorId],
    );
    const actorName = input.actorLabel?.trim() || user.rows[0]?.full_name || "";
    const pendingCount = Number(pending.rows[0]?.n ?? 0);
    const closedPeers = await db.query<{ user_id: string }>(
      `UPDATE ork_approval_approvers SET closed_without_decision = TRUE, closed_note = $3
        WHERE approval_id = $1 AND approver_slot = (SELECT approver_slot FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid)
          AND user_id <> $2::uuid AND decision IS NULL AND NOT closed_without_decision
        RETURNING user_id::text`,
      [input.approvalId, approverUserId, `Ответил ${shortPersonName(actorName)}`],
    );
    const closedPeerIds = new Set(closedPeers.rows.map((r) => r.user_id));
    const decisions = await db.query<{ approver_slot: number; decision: string }>(
      `SELECT approver_slot, decision FROM ork_approval_approvers
        WHERE approval_id=$1 AND decision IS NOT NULL ORDER BY approver_slot, decided_at`,
      [input.approvalId],
    );
    const pendingAfter = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND decision IS NULL AND closed_without_decision = FALSE`,
      [input.approvalId],
    );
    const requiredSlots = await db.query<{ approver_slot: number }>(
      `SELECT DISTINCT approver_slot FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY approver_slot`,
      [input.approvalId],
    );
    const slotSet = new Set(requiredSlots.rows.map((r) => r.approver_slot));
    const decidedSlots = new Set(decisions.rows.map((r) => r.approver_slot));
    const allOk = [...slotSet].every((s) => decisions.rows.some((d) => d.approver_slot === s && d.decision === "ok"));
    const anyNo = decisions.rows.some((d) => d.decision === "no");
    const anyEdit = decisions.rows.some((d) => d.decision === "edit");
    let isFinal = false;
    let prelimFinal: "ok" | "no" | "edit" | null = null;
    if (anyNo) {
      isFinal = true;
      prelimFinal = "no";
    } else if (anyEdit) {
      isFinal = true;
      prelimFinal = "edit";
    } else if (allOk && [...slotSet].every((s) => decidedSlots.has(s))) {
      isFinal = true;
      prelimFinal = "ok";
    } else if (Number(pendingAfter.rows[0]?.n ?? 0) === 0) {
      isFinal = true;
      prelimFinal = input.decision;
    }
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'approval_decision', $2, $3, $4::uuid, $5, $6::jsonb)`,
      [approval.claim_id, input.comment, input.approvalId, eventActorId, actorName,
        JSON.stringify({ decision: input.decision, channel: input.channel, final: isFinal, draft_edited: edited !== null })],
    );
    if (!isFinal) {
      await db.query("UPDATE ork_approvals SET awaiting_second = TRUE, updated_at=NOW() WHERE id=$1", [input.approvalId]);
      return { kind: "partial", decidedAt, decidedByName: actorName, closedPeerIds: [...closedPeerIds] };
    }
    const finalDecision = prelimFinal === "ok" && decisions.rows.length > 1
      ? aggregateDualDecision(decisions.rows.map((r) => ({ slot: r.approver_slot, decision: r.decision as "ok" | "no" | "edit" })))
      : (prelimFinal ?? input.decision);
    await db.query(
      `UPDATE ork_approvals SET status='decided', decision=$2, decided_at=$3, awaiting_second=FALSE, updated_at=NOW() WHERE id=$1`,
      [input.approvalId, finalDecision, decidedAt],
    );
    await db.query("DELETE FROM ork_approval_pending_replies WHERE approval_id=$1", [input.approvalId]);
    await onOrkApprovalOverdueResolved(db, input.approvalId);
    const claim = await db.query<{ b24_task_id: string; claim_no: string }>(
      "SELECT b24_task_id::text, claim_no FROM ork_claims WHERE id=$1::uuid",
      [approval.claim_id],
    );
    const all = await db.query<{ full_name: string; effective_b24_user_id: string | null; ork_role: string | null; user_role: string; decision: string; comment: string | null; channel: string; decided_at: Date; edited_draft_text: string | null }>(
      `SELECT u.full_name, ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id, aa.ork_role, u.role AS user_role, aa.decision, aa.comment, aa.channel, aa.decided_at, aa.edited_draft_text
         FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id LEFT JOIN ork_profiles p ON p.user_id=aa.user_id AND p.active
        WHERE aa.approval_id=$1 AND aa.decision IS NOT NULL ORDER BY aa.decided_at`,
      [input.approvalId],
    );
    const lastEdited = [...all.rows].reverse().find((r) => r.edited_draft_text !== null)?.edited_draft_text ?? null;
    const payload = {
      event: "approval.decided",
      approval_id: input.approvalId,
      claim_b24_task_id: Number(claim.rows[0]!.b24_task_id),
      claim_no: claim.rows[0]!.claim_no,
      stage: approval.stage,
      stage_title: orkStageTitle(approval.stage),
      decision: finalDecision,
      comment: input.comment,
      edited_draft_text: lastEdited,
      decided_by: {
        name: actorName,
        b24_id: user.rows[0]?.effective_b24_user_id ? Number(user.rows[0].effective_b24_user_id) : null,
        role: apiApproverRole(mine.ork_role, user.rows[0]?.role ?? "manager"),
      },
      decided_at: toMskIso(decidedAt),
      channel: input.channel,
      test_mode: approval.test_mode,
      approvals: all.rows.map((r) => ({
        name: r.full_name,
        b24_id: r.effective_b24_user_id ? Number(r.effective_b24_user_id) : null,
        role: apiApproverRole(r.ork_role, r.user_role),
        decision: r.decision,
        comment: r.comment ?? "",
        channel: r.channel,
        decided_at: toMskIso(r.decided_at),
      })),
    };
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId(input.approvalId, "decided"), "approval.decided", payload);
    const humanReq = await db.query<{ actor_user_id: string }>(
      `SELECT actor_user_id::text FROM ork_claim_events
        WHERE approval_id = $1 AND kind = 'approval_requested_human' ORDER BY created_at LIMIT 1`,
      [input.approvalId],
    );
    if (humanReq.rows[0]) {
      const meta = await db.query<{ client_name: string; test_mode: boolean }>(
        `SELECT client_name, test_mode FROM ork_claims WHERE id = $1::uuid`,
        [approval.claim_id],
      );
      const actionTitle = await db.query<{ title: string | null }>(
        `SELECT a.title FROM ork_approvals ap LEFT JOIN ork_approval_actions a ON a.code = ap.action_code WHERE ap.id = $1`,
        [input.approvalId],
      );
      const { notifyApprovalDecidedForRequester } = await import("./claim-lk-notify");
      await notifyApprovalDecidedForRequester(db, {
        approvalId: input.approvalId,
        claimId: approval.claim_id,
        claimNo: claim.rows[0]!.claim_no,
        clientName: meta.rows[0]?.client_name ?? "",
        testMode: approval.test_mode,
        actionTitle: actionTitle.rows[0]?.title ?? approval.draft_text ?? "Согласование",
        decision: finalDecision as "ok" | "no" | "edit",
        actorUserId: eventActorId,
      });
    }
    return { kind: "final", decision: finalDecision, outboxId, decidedAt, decidedByName: actorName, closedPeerIds: [...closedPeerIds] };
  });
  } catch (error) {
    throwIfPgLockConflict(error);
  }
  await writeOrkAudit(pool, {
    channel: input.channel === "max" ? "max_in" : input.channel === "telegram" ? "telegram_in" : "lk",
    action: `approval.decide.${input.decision}`,
    actorUserId: input.actingUserId ?? input.userId,
    target: input.approvalId,
    details: { result: result.kind },
  });
  const closedSet = new Set(result.kind === "final" || result.kind === "partial" ? result.closedPeerIds ?? [] : []);
  const answeredFor = input.actingUserId ?? input.userId;
  if (result.kind === "final") {
    if (result.outboxId) await attemptAgentDelivery(pool, result.outboxId);
    else deliverSoon(pool, result.outboxId);
    const meta = await pool.query<{
      claim_id: string; claim_no: string; stage: string; test_mode: boolean;
      category: string | null; client_name: string;
    }>(
      `SELECT c.id::text AS claim_id, c.claim_no, a.stage, (a.test_mode OR c.test_mode) AS test_mode,
              c.category, c.client_name
         FROM ork_approvals a JOIN ork_claims c ON c.id=a.claim_id WHERE a.id=$1`,
      [input.approvalId],
    );
    const m = meta.rows[0];
    if (m) {
      const decisionText =
        `Решение по согласованию · ${orkStageTitle(m.stage)} · №${m.claim_no} · ${result.decision}: ${shortPersonName(result.decidedByName ?? "")}${input.comment ? ` — ${input.comment}` : ""}`;
      await maybeSendAdminCopy(pool, {
        kind: "approval_decision",
        approvalId: input.approvalId,
        claimId: m.claim_id,
        testMode: m.test_mode,
        text: decisionText,
      });
      await maybeNotifyProjectExperts(pool, {
        claimId: m.claim_id,
        claimNo: m.claim_no,
        category: m.category,
        stage: m.stage,
        clientName: m.client_name,
        testMode: m.test_mode,
        eventKey: `approval:${input.approvalId}:decided:${result.decidedAt.getTime()}`,
        summary: decisionText,
        excludeUserId: input.actingUserId ?? input.userId,
      });
    }
    const marks: Record<string, string> = { ok: "✔ Согласовано", no: "✖ Отказ", edit: "✎ На правку" };
    const footerFinal = `${marks[result.decision]}: ${shortPersonName(result.decidedByName)} · ${toMskShort(result.decidedAt)}`;
    const closedNote = `Ответил ${shortPersonName(result.decidedByName)}`;
    await editApprovalMessengerDeliveries(pool, input.approvalId, (uid) => (
      closedSet.has(uid) ? closedNote : footerFinal
    ));
  } else if (result.kind === "partial") {
    const secondName = await pool.query<{ n: string }>(
      `SELECT u.full_name AS n FROM ork_approval_approvers aa JOIN users u ON u.id = aa.user_id
        WHERE aa.approval_id = $1 AND aa.approver_slot = 2 AND aa.decision IS NULL LIMIT 1`,
      [input.approvalId],
    );
    const waitLabel = shortPersonName(secondName.rows[0]?.n ?? "второй согласующий");
    const who = shortPersonName(result.decidedByName ?? "");
    const peerNote = who ? `Ответил ${who}` : "Ответил другой сотрудник";
    await editApprovalMessengerDeliveries(pool, input.approvalId, (uid) => {
      if (closedSet.has(uid)) return peerNote;
      if (uid === answeredFor) {
        return `✔ Ваш ответ учтён · ${toMskShort(result.decidedAt)}. Ждём второго ответа.`;
      }
      return `Ждём второго ответа: ${waitLabel}`;
    }, new Set([answeredFor]));
  }
  return result;
}

export async function cancelApproval(pool: Pool, approvalId: string): Promise<{ status: string; changed: boolean; outboxId: number | null }> {
  const r = await withTx(pool, async (db) => {
    const ar = await db.query<{
      status: string; claim_id: string; stage: string; test_mode: boolean; b24_task_id: string; claim_no: string;
      category: string | null; client_name: string;
    }>(
      `SELECT a.status, a.claim_id::text, a.stage, a.test_mode, c.b24_task_id::text, c.claim_no, c.category, c.client_name
         FROM ork_approvals a JOIN ork_claims c ON c.id=a.claim_id WHERE a.id=$1 FOR UPDATE`,
      [approvalId],
    );
    const row = ar.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Запрос не найден.");
    await assertClaimAllowsApprovalMutation(db, row.claim_id);
    if (row.status === "cancelled") return { status: "cancelled", changed: false, outboxId: null };
    if (row.status !== "pending") throw new OrkError(409, "ALREADY_DECIDED", "Решение уже принято, отмена невозможна.");
    await db.query("UPDATE ork_approvals SET status='cancelled', cancelled_at=NOW(), updated_at=NOW() WHERE id=$1", [approvalId]);
    await db.query("DELETE FROM ork_approval_pending_replies WHERE approval_id=$1", [approvalId]);
    await onOrkApprovalOverdueResolved(db, approvalId);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_label) VALUES ($1::uuid, 'approval_cancelled', 'Запрос отменён агентом', $2, 'ИИ-агент ОРК')`,
      [row.claim_id, approvalId],
    );
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId(approvalId, "cancelled"), "approval.cancelled", {
      event: "approval.cancelled",
      approval_id: approvalId,
      claim_b24_task_id: Number(row.b24_task_id),
      claim_no: row.claim_no,
      stage: row.stage,
      test_mode: row.test_mode,
      cancelled_at: toMskIso(new Date()),
    });
    return {
      status: "cancelled", changed: true, outboxId, claimId: row.claim_id, testMode: row.test_mode,
      claimNo: row.claim_no, stage: row.stage, category: row.category, clientName: row.client_name,
    };
  });
  if (r.changed) {
    if (r.outboxId) await attemptAgentDelivery(pool, r.outboxId);
    else deliverSoon(pool, r.outboxId);
    await editApprovalMessengerDeliveries(pool, approvalId, () => "Отменено");
    if ("claimId" in r && r.claimId) {
      const cancelText = `Согласование отменено агентом · ${approvalId}`;
      await maybeSendAdminCopy(pool, {
        kind: "approval_decision",
        approvalId,
        claimId: r.claimId,
        testMode: r.testMode,
        text: cancelText,
      });
      await maybeNotifyProjectExperts(pool, {
        claimId: r.claimId,
        claimNo: r.claimNo ?? "",
        category: r.category ?? null,
        stage: r.stage ?? null,
        clientName: r.clientName ?? "",
        testMode: r.testMode,
        eventKey: `approval:${approvalId}:cancelled`,
        summary: cancelText,
      });
    }
  }
  return { status: r.status, changed: r.changed, outboxId: r.outboxId };
}

export async function listApprovalsForAgent(
  pool: Pool,
  status: "pending" | "decided" | "cancelled" | null,
  since: string | null,
  includeArchived = false,
): Promise<unknown[]> {
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const r = await pool.query<{
    id: string; status: string; decision: string | null; stage: string; agent_code: string | null;
    category: string | null; b24_task_id: string; claim_no: string;
    decided_at: Date | null; created_at: Date; updated_at: Date; requested_roles: string[]; rules_applied: string[];
    approvers: unknown;
  }>(
    `SELECT a.id, a.status, a.decision, a.stage, a.agent_code, c.category, c.b24_task_id::text, c.claim_no, a.decided_at, a.created_at, a.updated_at,
            a.requested_roles, a.rules_applied,
            COALESCE((SELECT json_agg(json_build_object(
                       'name', u.full_name,
                       'b24_id', ${EFFECTIVE_USER_B24_SQL},
                       'role', CASE
                         WHEN p.ork_role IN ('ork_head', 'ork_executor') THEN 'ork_specialist'
                         WHEN p.ork_role = 'sales_head' THEN 'rop'
                         WHEN p.ork_role IS NOT NULL THEN p.ork_role
                         ELSE u.role END,
                       'reason', aa.reason, 'decision', aa.decision, 'comment', COALESCE(aa.comment, ''),
                       'channel', aa.channel, 'decided_at', aa.decided_at) ORDER BY aa.created_at)
                FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id
                LEFT JOIN ork_profiles p ON p.user_id=aa.user_id AND p.active
               WHERE aa.approval_id=a.id), '[]'::json) AS approvers
       FROM ork_approvals a JOIN ork_claims c ON c.id=a.claim_id
      WHERE ($1::text IS NULL OR a.status=$1) AND ($2::timestamptz IS NULL OR a.updated_at >= $2::timestamptz)
        AND ($3::boolean OR (c.archived_at IS NULL AND c.deleted_at IS NULL))
      ORDER BY a.updated_at DESC LIMIT 500`,
    [status, since, includeArchived],
  );
  return r.rows.map((row) => {
    const labels = formatOrkStageAgentLine({
      stage: row.stage,
      category: row.category,
      agent_code: row.agent_code,
      catalog,
    });
    return {
      approval_id: row.id,
      status: row.status,
      decision: row.decision,
      stage: row.stage,
      stage_title: labels.stage_title,
      agent_title: labels.agent_title,
      claim_b24_task_id: Number(row.b24_task_id),
      claim_no: row.claim_no,
      decided_at: row.decided_at ? toMskIso(row.decided_at) : null,
      created_at: toMskIso(row.created_at),
      updated_at: toMskIso(row.updated_at),
      required_roles: row.requested_roles ?? [],
      reason_second: row.rules_applied?.[0] ?? null,
      approvers: row.approvers,
    };
  });
}

export async function loadClaimSummaryForAgent(pool: Pool, b24TaskId: number): Promise<{
  stage: string | null;
  category: string | null;
  stage_title: string;
  agent_title: string | null;
} | null> {
  const r = await pool.query<{ stage: string | null; category: string | null; current_agent_code: string | null }>(
    `SELECT stage, category, current_agent_code FROM ork_claims WHERE b24_task_id = $1`,
    [b24TaskId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const labels = formatOrkStageAgentLine({
    stage: row.stage,
    category: row.category,
    agent_code: row.current_agent_code,
    catalog,
  });
  return { stage: row.stage, category: row.category, stage_title: labels.stage_title, agent_title: labels.agent_title };
}

export async function notifyUser(pool: Pool, b24UserId: number, text: string, claimB24TaskId: number | null): Promise<{ status: string }> {
  const p = await pool.query<{ user_id: string }>(
    `SELECT u.id::text AS user_id FROM users u
      LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active
      WHERE u.status = 'active' AND ${EFFECTIVE_USER_B24_SQL} = $1`,
    [b24UserId],
  );
  const profile = p.rows[0];
  if (!profile) throw new OrkError(404, "USER_NOT_FOUND", "Нет активного профиля ОРК с таким ID Б24.");
  let testMode = false;
  if (claimB24TaskId) {
    const claim = await pool.query<{ id: string; test_mode: boolean; deleted_at: Date | null; archived_at: Date | null }>(
      "SELECT id::text, test_mode, deleted_at, archived_at FROM ork_claims WHERE b24_task_id=$1",
      [claimB24TaskId],
    );
    const crow = claim.rows[0];
    if (crow) {
      testMode = Boolean(crow.test_mode);
      if (crow.deleted_at || crow.archived_at) {
        throw new OrkError(409, crow.deleted_at ? "claim_deleted" : "claim_archived", "Рекламация недоступна.");
      }
    }
  }
  const config = loadOrkConfig();
  if (!config.messengerDeliveryEnabled) {
    await writeOrkAudit(pool, { channel: "lk", action: "notify", actorUserId: profile.user_id, details: { status: "disabled" } });
    return { status: "disabled" };
  }
  const body = `${testMode ? "[ТЕСТ] " : ""}${redactPersonalData(text)}`;
  const client = await pool.connect();
  let delivered = false;
  try {
    const maxCfg = loadTanbotMaxStage2Config();
    const api = maxCfg.ok ? resolveTanbotMaxMessageApi(maxCfg.config.botToken, true) : null;
    if (api) {
      const accounts = (await listMessengerAccounts(client, "max", profile.user_id)).filter(
        (a) => !a.stopped_at && a.notifications_enabled,
      );
      for (const account of accounts) {
        const sent = await api.sendMessage({ userId: BigInt(account.messenger_user_id), text: body });
        if (sent.ok) delivered = true;
      }
    }
  } finally {
    client.release();
  }
  const status = delivered ? "sent" : "not_linked";
  await writeOrkAudit(pool, { channel: "lk", action: "notify", actorUserId: profile.user_id, details: { status } });
  await maybeSendAdminCopy(pool, {
    kind: "agent_notify",
    testMode,
    text: `Уведомление агента (б24 ${b24UserId}): ${body}`,
  });
  return { status };
}

export type { ClaimHumanField } from "./claim-human-actions";

export async function patchClaimByHuman(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  changes: Array<{ field: ClaimHumanField; before: unknown; after: unknown }>,
  workComment?: string | null,
): Promise<{ outboxId: number | null; message?: string; unchangedStage?: boolean }> {
  if (!changes.length) throw new OrkValidationError("Нет изменений.");
  const stageChange = changes.find((c) => c.field === "stage");
  const other = changes.filter((c) => c.field !== "stage");
  const r = await patchClaimStageByHuman(
    pool,
    claimId,
    actor,
    stageChange ? String(stageChange.after) : null,
    workComment ?? null,
    other as Array<{ field: ClaimHumanField; before: unknown; after: unknown }>,
  );
  return { outboxId: r.outboxId, message: r.message ?? undefined, unchangedStage: r.unchangedStage };
}

/* ---------------------------------------------------------------- comments */

export async function addClaimComment(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  text: string,
  category?: string | null,
  expertReply?: boolean,
): Promise<{ eventId: number; message: string }> {
  const r = await addClaimCommentWithCategory(pool, claimId, actor, text, category ?? null, { expertReply: Boolean(expertReply) });
  return { eventId: r.eventId, message: `№${r.claimNo}: комментарий добавлен.` };
}
