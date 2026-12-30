import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { enqueueApprovalMessengerDeliveries } from "./messenger/delivery";
import { maybeSendAdminCopy } from "./admin-copy";
import { maybeNotifyProjectExperts, listActiveProjectExperts, expertWantsClaim } from "./expert-inform";
import {
  actionCodeForClaim,
  approverReasonForDb,
  pickHumanApprovalInserts,
  resolveApprovers,
  uniqueApproversForPicker,
} from "./approval-resolve";
import { detectAutoApprovalNone, insertAutoDecidedApproval } from "./approval-auto";
import { toMskIso } from "./format";
import { orkStageTitle } from "./stage-catalog";
import { OrkError } from "./errors";
import { OrkValidationError } from "./validate";
import { withTx, loadOrkSettings, secondApproverReasons } from "./service";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";
import type { OrkActor } from "./access";
import { assertClaimHumanMutationAllowed } from "./claim-lifecycle";
import { assertIntakeCompleteForStageLeave } from "./claim-intake-guard";

export { syncDraftDecisionsAfterAgentDrafts } from "./claim-draft-state";

type Db = Pool | PoolClient;

export type ClaimHumanField = "stage" | "amount_estimate" | "decision_label";

const COMMENT_CATEGORIES = new Set(["VH", "MK", "NP", "HW", "SRV"]);

function newApprovalId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(20);
  let out = "apr_";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export async function isOrkHandoffAssigneeEligible(db: Db, userId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1
       FROM users u
       JOIN ork_profiles p ON p.user_id = u.id AND p.active
      WHERE u.id = $1::uuid
        AND u.status = 'active'
        AND (
          p.ork_role IN ('ork_head', 'ork_executor')
          OR 'ork_head' = ANY (p.ork_roles)
          OR 'ork_executor' = ANY (p.ork_roles)
        )
      LIMIT 1`,
    [userId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function listOrkTeamAssignees(db: Db): Promise<Array<{ user_id: string; full_name: string; ork_role: string | null }>> {
  const r = await db.query<{ user_id: string; full_name: string; ork_role: string | null }>(
    `SELECT u.id::text AS user_id, u.full_name, p.ork_role
       FROM ork_profiles p
       JOIN users u ON u.id = p.user_id
      WHERE p.active AND u.status = 'active'
        AND (
          p.ork_role IN ('ork_head', 'ork_executor')
          OR 'ork_head' = ANY (p.ork_roles)
          OR 'ork_executor' = ANY (p.ork_roles)
        )
      ORDER BY u.full_name`,
  );
  return r.rows;
}

export async function loadOpenExpertRequest(
  db: Db,
  claimId: string,
): Promise<{
  id: string;
  expert_user_id: string;
  expert_name: string;
  expert_categories: string[];
  factory_coordinator: boolean;
  question_text: string;
  requested_at: Date;
  requested_by_name: string;
  requested_by_user_id: string;
} | null> {
  const r = await db.query<{
    id: string;
    expert_user_id: string;
    expert_name: string;
    expert_categories: string[];
    factory_coordinator: boolean;
    question_text: string;
    requested_at: Date;
    requested_by_name: string;
    requested_by_user_id: string;
  }>(
    `SELECT r.id::text, r.expert_user_id::text, u.full_name AS expert_name,
            COALESCE(p.expert_categories, '{}') AS expert_categories,
            COALESCE(p.factory_coordinator, FALSE) AS factory_coordinator,
            r.question_text, r.requested_at, ru.full_name AS requested_by_name,
            r.requested_by_user_id::text
       FROM ork_claim_expert_requests r
       JOIN users u ON u.id = r.expert_user_id
       LEFT JOIN ork_profiles p ON p.user_id = u.id
       JOIN users ru ON ru.id = r.requested_by_user_id
      WHERE r.claim_id = $1::uuid AND r.closed_at IS NULL
      ORDER BY r.requested_at DESC
      LIMIT 1`,
    [claimId],
  );
  return r.rows[0] ?? null;
}

function parseCommentCategory(raw: unknown, fallback: string | null): string {
  const cat = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (!cat) return fallback && COMMENT_CATEGORIES.has(fallback) ? fallback : "VH";
  if (!COMMENT_CATEGORIES.has(cat)) throw new OrkValidationError("category: VH | MK | NP | HW | SRV.");
  return cat;
}

export async function assignClaimResponsible(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  assigneeUserId: string,
): Promise<{ message: string; outboxId: number | null }> {
  const actorUserId = actor.userId;
  const actorName = actor.fullName;
  if (!assigneeUserId) throw new OrkValidationError("user_id: обязательное поле.");
  const team = await listOrkTeamAssignees(pool);
  if (!team.some((t) => t.user_id === assigneeUserId)) {
    throw new OrkValidationError("Выберите активного сотрудника команды ОРК.");
  }
  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await db.query<{
      b24_task_id: string;
      claim_no: string;
      test_mode: boolean;
      responsible_user_id: string | null;
      manual_by: string | null;
    }>(
      `SELECT b24_task_id::text, claim_no, test_mode, responsible_user_id::text, manual_by::text
         FROM ork_claims WHERE id = $1::uuid`,
      [claimId],
    );
    const row = claim.rows[0]!;
    if (row.manual_by && row.manual_by !== actorUserId) {
      throw new OrkError(403, "FORBIDDEN", "Рекламация ведётся вручную другим сотрудником.");
    }
    const prevId = row.responsible_user_id;
    if (prevId === assigneeUserId) {
      throw new OrkValidationError("Ответственный не изменился.");
    }
    await db.query(`UPDATE ork_claims SET responsible_user_id = $2::uuid, updated_at = NOW() WHERE id = $1::uuid`, [
      claimId,
      assigneeUserId,
    ]);
    const names = await db.query<{ id: string; full_name: string }>(
      `SELECT id::text, full_name FROM users WHERE id = ANY($1::uuid[])`,
      [[prevId, assigneeUserId].filter(Boolean)],
    );
    const nameById = new Map(names.rows.map((n) => [n.id, n.full_name]));
    const assigneeName = nameById.get(assigneeUserId) ?? "";
    const prevName = prevId ? nameById.get(prevId) ?? null : null;
    const timeline = `Ответственный: ${assigneeName}`;
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'claim_assigned', $2, $3::uuid, $4, $5::jsonb)`,
      [claimId, timeline, actorUserId, actorName, JSON.stringify({ assignee_user_id: assigneeUserId, previous_user_id: prevId })],
    );
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId("claim", claimId, "assigned", assigneeUserId), "claim.assigned", {
      event: "claim.assigned",
      claim_b24_task_id: Number(row.b24_task_id),
      claim_no: row.claim_no,
      test_mode: row.test_mode,
      author: { name: actorName, user_id: actorUserId },
      assignee: { user_id: assigneeUserId, name: assigneeName },
      previous: prevId ? { user_id: prevId, name: prevName } : null,
      updated_at: toMskIso(new Date()),
    });
    return {
      message: `№${row.claim_no}: ответственный ${assigneeName}.`,
      outboxId,
    };
  });
  deliverSoon(pool, result.outboxId);
  return result;
}

export async function patchClaimStageByHuman(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  stage: string | null,
  workComment: string | null,
  otherChanges: Array<{ field: ClaimHumanField; before: unknown; after: unknown }>,
): Promise<{ message: string | null; outboxId: number | null; unchangedStage: boolean }> {
  const actorUserId = actor.userId;
  const actorName = actor.fullName;
  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await db.query<{ b24_task_id: string; claim_no: string; test_mode: boolean; stage: string | null; manual_by: string | null }>(
      `SELECT b24_task_id::text, claim_no, test_mode, stage, manual_by::text FROM ork_claims WHERE id = $1::uuid`,
      [claimId],
    );
    const row = claim.rows[0]!;
    if (row.manual_by && row.manual_by !== actorUserId) {
      throw new OrkError(403, "FORBIDDEN", "Рекламация ведётся вручную другим сотрудником.");
    }
    if (stage !== null && row.stage === stage && !otherChanges.length) {
      return { message: "Этап не изменился", outboxId: null, unchangedStage: true };
    }
    if (stage !== null && row.stage !== stage) {
      await assertIntakeCompleteForStageLeave(db, claimId, row.stage, stage);
    }
    const setParts: string[] = [];
    const values: unknown[] = [claimId];
    let n = 2;
    const changes: Array<{ field: string; before: unknown; after: unknown }> = [];
    if (stage !== null && row.stage !== stage) {
      setParts.push(
        `stage=$${n}`,
        `waiting_client = NULL`,
        `agent_status_label = ''`,
        `closed_at = CASE WHEN $${n} = 'P7' THEN COALESCE(closed_at, NOW()) WHEN closed_at IS NOT NULL AND $${n} <> 'P7' THEN NULL ELSE closed_at END`,
      );
      values.push(stage);
      n += 1;
      changes.push({ field: "stage", before: row.stage, after: stage });
    }
    for (const ch of otherChanges) {
      if (ch.field === "amount_estimate") {
        setParts.push(`amount_estimate=$${n}`);
        values.push(ch.after);
        n += 1;
        changes.push(ch);
      } else if (ch.field === "decision_label") {
        setParts.push(`fields = jsonb_set(fields, '{decision_label}', to_jsonb($${n}::text), true)`);
        values.push(String(ch.after ?? ""));
        n += 1;
        changes.push(ch);
      }
    }
    if (setParts.length) {
      await db.query(`UPDATE ork_claims SET ${setParts.join(", ")}, updated_at=NOW() WHERE id=$1::uuid`, values);
    }
    if (changes.some((c) => c.field === "stage") && stage !== null) {
      const stageName = orkStageTitle(stage);
      const text = workComment?.trim()
        ? `Этап: ${stage} · ${stageName}. ${workComment.trim()}`
        : `Этап: ${stage} · ${stageName}`;
      await db.query(
        `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
         VALUES ($1::uuid, 'claim_stage_human', $2, $3::uuid, $4, $5::jsonb)`,
        [claimId, text, actorUserId, actorName, JSON.stringify({ stage, comment: workComment?.trim() || null })],
      );
    }
    const outboxId = changes.length
      ? await enqueueAgentEvent(db, buildDeliveryId("claim", claimId, "human", Date.now()), "claim.updated_by_human", {
          event: "claim.updated_by_human",
          claim_b24_task_id: Number(row.b24_task_id),
          claim_no: row.claim_no,
          test_mode: row.test_mode,
          author: { name: actorName, user_id: actorUserId },
          changes,
          comment: workComment?.trim() || null,
          updated_at: toMskIso(new Date()),
        })
      : null;
    const stageMsg = changes.some((c) => c.field === "stage") && stage ? `№${row.claim_no}: этап ${stage}.` : null;
    return { message: stageMsg, outboxId, unchangedStage: false };
  });
  deliverSoon(pool, result.outboxId);
  return result;
}

type ClaimApprovalContext = {
  id: string;
  b24_task_id: string;
  claim_no: string;
  client_name: string;
  client_is_top: boolean;
  client_is_key: boolean;
  stage: string | null;
  category: string | null;
  claim_type: string | null;
  fields: Record<string, unknown>;
  amount_estimate: string | null;
  repeat_of: string[];
  test_mode: boolean;
  closed_at: Date | null;
  lk_client_guid: string | null;
};

function humanApprovalActionCode(
  row: Pick<ClaimApprovalContext, "category" | "client_is_top" | "client_is_key">,
  stage: string,
): string {
  return actionCodeForClaim({
    category: row.category,
    clientIsTop: row.client_is_top,
    clientIsKey: row.client_is_key,
    stage,
  });
}

async function resolveClaimStageApprovers(
  db: Db,
  row: ClaimApprovalContext,
  stage: string,
  settings: Awaited<ReturnType<typeof loadOrkSettings>>,
) {
  const amount = row.amount_estimate !== null ? Number(row.amount_estimate) : null;
  const repeatHints = await secondApproverReasons(db, row, stage, amount, settings);
  const actionCode = humanApprovalActionCode(row, stage);
  return resolveApprovers(db, {
    claimId: row.id,
    category: row.category,
    actionCode,
    stage,
    clientGuid: row.lk_client_guid ?? null,
    amount,
    thresholdRub: settings.thresholdRub,
    clientIsTop: row.client_is_top,
    clientIsKey: row.client_is_key,
    repeatReasons: repeatHints,
  });
}

export async function buildHumanApprovalForm(
  db: Db,
  claimId: string,
): Promise<{
  stages: Array<{ code: string; name: string }>;
  approvers_by_stage: Record<string, Array<{ user_id: string; full_name: string }>>;
  default_stage: string;
  default_approver_user_id: string | null;
}> {
  const claim = await db.query<ClaimApprovalContext>(
    `SELECT id::text, b24_task_id::text, claim_no, client_name, client_is_top, client_is_key, stage, category, claim_type,
            fields, amount_estimate::text, repeat_of::text[], test_mode, closed_at, lk_client_guid::text
       FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const row = claim.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  const settings = await loadOrkSettings(db);
  const stageRows = await db.query<{ stage_code: string | null; sort_order: number }>(
    `SELECT a.stage_code, a.sort_order
       FROM ork_approval_actions a
       JOIN ork_approval_rules r ON r.action_code = a.code
      WHERE a.section = 'ork' AND a.requires_approval AND r.approver_kind <> 'none' AND a.stage_code IS NOT NULL
      ORDER BY a.sort_order, a.code`,
  );
  const stageCodes: string[] = [];
  const seen = new Set<string>();
  for (const s of stageRows.rows) {
    const code = String(s.stage_code || "").trim();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    stageCodes.push(code);
  }
  const approvers_by_stage: Record<string, Array<{ user_id: string; full_name: string }>> = {};
  for (const code of stageCodes) {
    const resolved = await resolveClaimStageApprovers(db, row, code, settings);
    const picked = uniqueApproversForPicker(resolved);
    if (!picked.length) continue;
    const names = await db.query<{ id: string; full_name: string }>(
      `SELECT id::text, full_name FROM users WHERE id = ANY($1::uuid[])`,
      [picked.map((p) => p.userId)],
    );
    const nameById = new Map(names.rows.map((n) => [n.id, n.full_name]));
    approvers_by_stage[code] = picked.map((p) => ({
      user_id: p.userId,
      full_name: nameById.get(p.userId) ?? p.userId,
    }));
  }
  const stagesWithApprovers = stageCodes.filter((c) => (approvers_by_stage[c]?.length ?? 0) > 0);
  const stages = stagesWithApprovers.map((code) => ({
    code,
    name: orkStageTitle(code),
  }));
  let defaultStage = row.stage && stagesWithApprovers.includes(row.stage) ? row.stage : null;
  if (!defaultStage && stagesWithApprovers.includes("P4")) defaultStage = "P4";
  if (!defaultStage) defaultStage = stagesWithApprovers[0] ?? "P4";
  const defaultApprover = approvers_by_stage[defaultStage]?.[0]?.user_id ?? null;
  return {
    stages,
    approvers_by_stage,
    default_stage: defaultStage,
    default_approver_user_id: defaultApprover,
  };
}

export async function requestApprovalByHuman(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  input: { stage: string; approverUserId: string | null; question: string },
): Promise<{ message: string; approvalId: string; outboxId: number | null }> {
  const actorUserId = actor.userId;
  const actorName = actor.fullName;
  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await db.query<{
      id: string;
      b24_task_id: string;
      claim_no: string;
      test_mode: boolean;
      closed_at: Date | null;
      category: string | null;
      amount_estimate: string | null;
      client_is_top: boolean;
      client_is_key: boolean;
      repeat_of: string[];
      lk_client_guid: string | null;
      stage: string | null;
      client_name: string;
      claim_type: string | null;
      fields: Record<string, unknown>;
    }>(
      `SELECT id::text, b24_task_id::text, claim_no, test_mode, closed_at, category, amount_estimate::text,
              client_is_top, client_is_key, repeat_of::text[], lk_client_guid::text, stage, client_name, claim_type, fields
         FROM ork_claims WHERE id = $1::uuid FOR UPDATE`,
      [claimId],
    );
    const row = claim.rows[0]!;
    if (row.closed_at) throw new OrkError(409, "CLAIM_CLOSED", "Претензия закрыта.");
    const settings = await loadOrkSettings(db);
    const amount = row.amount_estimate !== null ? Number(row.amount_estimate) : null;
    const claimRow = {
      id: row.id,
      b24_task_id: row.b24_task_id,
      claim_no: row.claim_no,
      client_name: row.client_name,
      client_is_top: row.client_is_top,
      client_is_key: row.client_is_key,
      stage: row.stage,
      category: row.category,
      claim_type: row.claim_type,
      fields: row.fields,
      amount_estimate: row.amount_estimate,
      repeat_of: row.repeat_of,
      test_mode: row.test_mode,
      closed_at: row.closed_at,
      lk_client_guid: row.lk_client_guid,
    };
    const repeatHints = await secondApproverReasons(db, claimRow, input.stage, amount, settings);
    const actionCode = humanApprovalActionCode(row, input.stage);
    const question =
      input.question.trim() ||
      `${orkStageTitle(input.stage)}: нужно ваше подтверждение`;
    const autoNone = await detectAutoApprovalNone(db, {
      claimId: row.id,
      category: row.category,
      actionCode,
      stage: input.stage,
      clientGuid: row.lk_client_guid,
      amount,
      thresholdRub: settings.thresholdRub,
      clientIsTop: row.client_is_top,
      clientIsKey: row.client_is_key,
      repeatReasons: repeatHints,
    });
    if (autoNone) {
      const { approvalId } = await insertAutoDecidedApproval(
        db,
        {
          claimB24TaskId: Number(row.b24_task_id),
          stage: input.stage,
          section: "ork",
          objectType: "claim",
          agentCode: null,
          approverRoles: [],
          approverB24Ids: [],
          question,
          options: ["ok", "no", "edit"],
          dueAt: new Date(Date.now() + 86400000).toISOString(),
          priority: "normal",
          draftKind: null,
          draftText: null,
          claimId: row.id,
          claimNo: row.claim_no,
          actionCode,
          testMode: row.test_mode || settings.globalTestMode,
          amount,
        },
        autoNone,
        { actorUserId, actorName, question },
      );
      return {
        approvalId,
        claimNo: row.claim_no,
        testMode: row.test_mode || settings.globalTestMode,
        question: input.question,
        outboxId: null,
        auto: true as const,
      };
    }
    const resolved = await resolveClaimStageApprovers(db, { ...claimRow, lk_client_guid: row.lk_client_guid }, input.stage, settings);
    if (!resolved.length) throw new OrkError(422, "APPROVER_NOT_FOUND", "Не найден согласующий по правилам.");
    const slot1Ids = new Set(resolved.filter((r) => r.slot === 1).map((r) => r.userId));
    if (input.approverUserId && !slot1Ids.has(input.approverUserId)) {
      throw new OrkValidationError("Согласующий не подходит для выбранного этапа.");
    }
    const approvers = pickHumanApprovalInserts(resolved, input.approverUserId);
    if (!approvers.length) throw new OrkError(422, "APPROVER_NOT_FOUND", "Не найден согласующий по правилам.");
    const approvalId = newApprovalId();
    const testMode = row.test_mode || settings.globalTestMode;
    const slotRoles = new Map<number, string>();
    for (const c of approvers) {
      if (!slotRoles.has(c.slot)) slotRoles.set(c.slot, c.lkRole);
    }
    const requiredRoles = [...slotRoles.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
    await db.query(
      `INSERT INTO ork_approvals (id, claim_id, stage, question, options, amount, due_at, priority,
          requested_roles, rules_applied, test_mode, section, object_type, action_code, awaiting_second)
       VALUES ($1,$2::uuid,$3,$4,$5::text[],$6,NOW() + INTERVAL '1 day','normal',$7::text[],$8::text[],$9,$10,$11,$12,FALSE)`,
      [
        approvalId,
        claimId,
        input.stage,
        question,
        ["ok", "no", "edit"],
        amount,
        requiredRoles,
        repeatHints,
        testMode,
        "ork",
        "claim",
        actionCode,
      ],
    );
    for (const c of approvers) {
      const prof = await db.query<{ ork_role: string | null; effective_b24_user_id: string | null }>(
        `SELECT p.ork_role, ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id
           FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active WHERE u.id=$1::uuid`,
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
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'approval_requested_human', $2, $3, $4::uuid, $5, $6::jsonb)`,
      [
        claimId,
        question,
        approvalId,
        actorUserId,
        actorName,
        JSON.stringify({ stage: input.stage, requested_by_human: true }),
      ],
    );
    const outboxId = await enqueueAgentEvent(
      db,
      buildDeliveryId("approval", approvalId, "human"),
      "approval.requested_by_human",
      {
        event: "approval.requested_by_human",
        approval_id: approvalId,
        claim_b24_task_id: Number(row.b24_task_id),
        claim_no: row.claim_no,
        test_mode: testMode,
        stage: input.stage,
        question,
        author: { name: actorName, user_id: actorUserId },
        created_at: toMskIso(new Date()),
      },
    );
    return { approvalId, claimNo: row.claim_no, testMode, question, outboxId, auto: false as const };
  });
  if ((result as { auto?: boolean }).auto) {
    deliverSoon(pool, null);
    return {
      message: `№${result.claimNo}: согласование не требуется по правилам.`,
      approvalId: result.approvalId,
      outboxId: result.outboxId,
    };
  }
  await enqueueApprovalMessengerDeliveries(pool, result.approvalId);
  await maybeSendAdminCopy(pool, {
    kind: "approval_created",
    approvalId: result.approvalId,
    claimId,
    testMode: result.testMode,
    text: `Запрос согласования (человек) · №${result.claimNo}\n${result.question}`,
  });
  deliverSoon(pool, result.outboxId);
  return {
    message: `№${result.claimNo}: запрошено согласование.`,
    approvalId: result.approvalId,
    outboxId: result.outboxId,
  };
}

export async function requestClaimExpert(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  expertUserId: string,
  questionRaw: string,
): Promise<{ message: string; outboxId: number | null }> {
  const actorUserId = actor.userId;
  const actorName = actor.fullName;
  await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
  });
  const experts = await listActiveProjectExperts(pool);
  const expert = experts.find((e) => e.user_id === expertUserId);
  if (!expert) throw new OrkValidationError("Выберите активного эксперта.");
  const claimMeta = await pool.query<{ category: string | null; stage: string | null; agent_blocks: unknown; client_name: string; claim_no: string; test_mode: boolean }>(
    `SELECT category, stage, agent_blocks, client_name, claim_no, test_mode FROM ork_claims WHERE id=$1::uuid`,
    [claimId],
  );
  const cm = claimMeta.rows[0];
  if (!cm || !expertWantsClaim(expert, cm)) {
    throw new OrkValidationError("Эксперт не подходит для категории рекламации.");
  }
  const question = questionRaw.trim() || "Нужно мнение эксперта по рекламации.";
  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const open = await loadOpenExpertRequest(db, claimId);
    if (open) throw new OrkError(409, "EXPERT_REQUEST_OPEN", "Уже есть открытый запрос эксперту.");
    const claim = await db.query<{ b24_task_id: string; claim_no: string; test_mode: boolean }>(
      `SELECT b24_task_id::text, claim_no, test_mode FROM ork_claims WHERE id=$1::uuid`,
      [claimId],
    );
    const row = claim.rows[0]!;
    const ins = await db.query<{ id: string; requested_at: Date }>(
      `INSERT INTO ork_claim_expert_requests (claim_id, expert_user_id, question_text, requested_by_user_id)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid)
       RETURNING id::text, requested_at`,
      [claimId, expertUserId, question, actorUserId],
    );
    const expertName = (await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id=$1::uuid`, [expertUserId]))
      .rows[0]?.full_name ?? "";
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'expert_requested', $2, $3::uuid, $4, $5::jsonb)`,
      [
        claimId,
        `Запрос эксперту ${expertName}: ${question}`,
        actorUserId,
        actorName,
        JSON.stringify({ expert_user_id: expertUserId, request_id: ins.rows[0]!.id }),
      ],
    );
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId("claim", claimId, "expert", ins.rows[0]!.id), "claim.expert_requested", {
      event: "claim.expert_requested",
      claim_b24_task_id: Number(row.b24_task_id),
      claim_no: row.claim_no,
      test_mode: row.test_mode,
      expert: { user_id: expertUserId, name: expertName },
      question,
      author: { name: actorName, user_id: actorUserId },
      requested_at: toMskIso(ins.rows[0]!.requested_at),
    });
    return { message: `№${row.claim_no}: запрос эксперту отправлен.`, outboxId, requestId: ins.rows[0]!.id };
  });
  deliverSoon(pool, result.outboxId);
  await maybeNotifyProjectExperts(pool, {
    claimId,
    claimNo: cm.claim_no,
    category: cm.category,
    stage: cm.stage,
    clientName: cm.client_name,
    testMode: cm.test_mode,
    eventKey: `expert-req:${result.requestId}`,
    summary: `Запрос ОРК: ${question.slice(0, 280)}`,
    excludeUserId: actorUserId,
  });
  return { message: result.message, outboxId: result.outboxId };
}

export async function addClaimCommentWithCategory(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  text: string,
  category: string | null,
  options: { expertReply?: boolean },
): Promise<{ eventId: number; expertClosed: boolean; outboxId: number | null; claimNo: string }> {
  const userId = actor.userId;
  const r = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await db.query<{ b24_task_id: string; claim_no: string; client_name: string; test_mode: boolean; category: string | null; stage: string | null; manual_by: string | null }>(
      `SELECT b24_task_id::text, claim_no, client_name, test_mode, category, stage, manual_by::text FROM ork_claims WHERE id=$1::uuid`,
      [claimId],
    );
    if (!claim.rows[0]) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const effectiveCat = parseCommentCategory(category, claim.rows[0].category);
    const u = await db.query<{ full_name: string; effective_b24_user_id: string | null }>(
      `SELECT u.full_name, ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id
         FROM users u LEFT JOIN ork_profiles p ON p.user_id=u.id AND p.active WHERE u.id=$1::uuid`,
      [userId],
    );
    const openReq = await loadOpenExpertRequest(db, claimId);
    let expertClosed = false;
    if (options.expertReply) {
      if (!openReq || openReq.expert_user_id !== userId) {
        throw new OrkError(403, "FORBIDDEN", "Ответить может только адресат запроса эксперту.");
      }
      expertClosed = true;
    }
    const ev = await db.query<{ id: string; created_at: Date }>(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'comment', $2, $3::uuid, $4, $5::jsonb)
       RETURNING id::text, created_at`,
      [
        claimId,
        text,
        userId,
        u.rows[0]?.full_name ?? "",
        JSON.stringify({ category: effectiveCat, raw_text: text, expert_reply: expertClosed || undefined }),
      ],
    );
    const eventId = Number(ev.rows[0]!.id);
    if (expertClosed && openReq) {
      await db.query(
        `UPDATE ork_claim_expert_requests SET closed_at = NOW(), answer_event_id = $2 WHERE id = $1::uuid`,
        [openReq.id, eventId],
      );
      await db.query(
        `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
         VALUES ($1::uuid, 'expert_answered', $2, $3::uuid, $4, $5::jsonb)`,
        [claimId, "Эксперт ответил комментарием", userId, u.rows[0]?.full_name ?? "", JSON.stringify({ request_id: openReq.id })],
      );
      const { notifyExpertAnsweredForRequester } = await import("./claim-lk-notify");
      await notifyExpertAnsweredForRequester(db, {
        claimId,
        claimNo: claim.rows[0].claim_no as string,
        clientName: claim.rows[0].client_name as string,
        testMode: Boolean(claim.rows[0].test_mode),
        requesterUserId: openReq.requested_by_user_id,
        expertUserId: userId,
        requestId: openReq.id,
      });
    }
    const eventType = expertClosed ? "claim.expert_answered" : "claim.comment";
    const claimStage = claim.rows[0].stage as string | null;
    const manualLead = Boolean(claim.rows[0].manual_by) && !expertClosed;
    const outboxPayload: Record<string, unknown> = {
      event: eventType,
      claim_b24_task_id: Number(claim.rows[0].b24_task_id),
      claim_no: claim.rows[0].claim_no,
      stage: claimStage,
      stage_title: claimStage ? orkStageTitle(claimStage) : null,
      test_mode: claim.rows[0].test_mode,
      text,
      category: expertClosed ? null : effectiveCat,
      author: {
        name: u.rows[0]?.full_name ?? "",
        b24_id: u.rows[0]?.effective_b24_user_id ? Number(u.rows[0].effective_b24_user_id) : null,
        user_id: userId,
      },
      created_at: toMskIso(ev.rows[0]!.created_at),
    };
    if (expertClosed && openReq) outboxPayload.request_id = openReq.id;
    const outboxId = manualLead
      ? null
      : await enqueueAgentEvent(db, buildDeliveryId("claim", "comment", eventId), eventType, outboxPayload);
    return { eventId, expertClosed, outboxId, claimNo: claim.rows[0].claim_no };
  });
  deliverSoon(pool, r.outboxId);
  const meta = await pool.query<{
    id: string; claim_no: string; category: string | null; stage: string | null; client_name: string; test_mode: boolean;
  }>(`SELECT id::text, claim_no, category, stage, client_name, test_mode FROM ork_claims WHERE id=$1::uuid`, [claimId]);
  const c = meta.rows[0];
  if (c && !r.expertClosed) {
    await maybeNotifyProjectExperts(pool, {
      claimId: c.id,
      claimNo: c.claim_no,
      category: c.category,
      stage: c.stage,
      clientName: c.client_name,
      testMode: c.test_mode,
      eventKey: `comment:${r.eventId}`,
      summary: `Комментарий в претензии: ${text.slice(0, 280)}`,
      excludeUserId: userId,
    });
  }
  return r;
}