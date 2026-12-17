import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";
import { OrkValidationError } from "./validate";
import type { OrkActor } from "./access";
import { canEditClaimApprovalRoute } from "./access";
import { assertApprovalApproverBody } from "./approval-settings";
import {
  actionCodeForClaim,
  evaluateStoredRuleBroken,
  loadCategoryApprovalRule,
  loadClaimRouteSlot,
  ORK_APPROVAL_CATEGORIES,
  resolveApprovers,
  type StoredApproverSpec,
} from "./approval-resolve";
import type { OrkApprovalCategory } from "./approval-resolve";
import { buildClaimStageHistory, buildClaimStageScale } from "./claim-stage-scale";
import { orkStageScaleShortTitle } from "./stage-catalog";
import { getOrkBranchFCodes, getOrkBranchMCodes } from "./stage-registry";
import { secondApproverReasons, loadOrkSettings } from "./service";
import { LK_POSITION_OPTIONS } from "./approval-settings";
import { enqueueApprovalMessengerDeliveries } from "./messenger/delivery";
import { editApprovalMessengerDeliveries } from "./messenger/edit-deliveries";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";

type Db = Pool | PoolClient;

export type RouteSlotSource =
  | "claim"
  | "category"
  | "general"
  | "condition"
  | "none";

export type RouteSlotView = {
  slot: 1 | 2;
  approver_kind: "none" | "user" | "role";
  approver_user_id: string | null;
  approver_role: string | null;
  display_name: string;
  source: RouteSlotSource;
  source_label: string;
  claim_override: boolean;
  broken: boolean;
  condition_key?: string | null;
};

export type RouteStepView = {
  action_code: string;
  stage_code: string;
  stage_short: string;
  branch_hint: "mechanical" | "factory" | null;
  state: "done" | "current" | "ahead";
  state_label: string;
  slots: RouteSlotView[];
  decided_summary: string | null;
  can_edit: boolean;
};

type ClaimRow = {
  id: string;
  claim_no: string;
  category: string | null;
  claim_type: string | null;
  stage: string | null;
  client_is_top: boolean;
  client_is_key: boolean;
  amount_estimate: string | null;
  repeat_of: string[];
  lk_client_guid: string | null;
  closed_at: Date | null;
  test_mode: boolean;
};

async function loadClaim(db: Db, claimId: string): Promise<ClaimRow | null> {
  const r = await db.query<ClaimRow>(
    `SELECT id::text, claim_no, category, claim_type, stage, client_is_top, client_is_key,
            amount_estimate::text, repeat_of::text[], lk_client_guid::text, closed_at, test_mode
       FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  return r.rows[0] ?? null;
}

function displayForSpec(spec: StoredApproverSpec, users: Map<string, string>): string {
  if (spec.approver_kind === "none") return "Без подтверждения";
  if (spec.approver_kind === "user" && spec.approver_user_id) {
    return users.get(spec.approver_user_id) ?? "Сотрудник";
  }
  if (spec.approver_kind === "role" && spec.approver_role) {
    return LK_POSITION_OPTIONS.find((p) => p.code === spec.approver_role)?.label ?? spec.approver_role;
  }
  return "—";
}

function sourceLabel(source: RouteSlotSource, category: string | null, conditionKey?: string | null): string {
  if (source === "general") return "общее правило";
  if (source === "category" && category) {
    const labels: Record<string, string> = { VH: "ВХ", MK: "МК", NP: "НП", HW: "Фурнитура", SRV: "Доставка и установка" };
    return `правило: ${labels[category] ?? category}`;
  }
  if (source === "claim") return "только в этой рекламации";
  if (source === "condition" && conditionKey === "threshold") return "второй: сумма выше порога";
  if (source === "condition" && conditionKey === "top_key") return "второй: ТОП-клиент";
  if (source === "condition" && conditionKey === "repeat") return "второй: повтор";
  if (source === "none") return "";
  return "";
}

async function effectiveSlotSpec(
  db: Db,
  claim: ClaimRow,
  actionCode: string,
  slot: 1 | 2,
  settings: Awaited<ReturnType<typeof loadOrkSettings>>,
): Promise<{ spec: StoredApproverSpec; source: RouteSlotSource; condition_key: string | null; claim_override: boolean }> {
  const claimSlot = await loadClaimRouteSlot(db, claim.id, actionCode, slot);
  if (claimSlot) {
    return { spec: claimSlot, source: "claim", condition_key: null, claim_override: true };
  }
  if (slot === 1) {
    if (claim.category) {
      const cat = await loadCategoryApprovalRule(db, actionCode, claim.category);
      if (cat && !(await evaluateStoredRuleBroken(db, cat, claim.lk_client_guid))) {
        return { spec: cat, source: "category", condition_key: null, claim_override: false };
      }
    }
    const resolved = await resolveApprovers(db, {
      claimId: null,
      category: claim.category,
      actionCode,
      stage: "",
      clientGuid: claim.lk_client_guid,
      amount: claim.amount_estimate !== null ? Number(claim.amount_estimate) : null,
      thresholdRub: settings.thresholdRub,
      clientIsTop: claim.client_is_top,
      clientIsKey: claim.client_is_key,
      repeatReasons: [],
    });
    const slot1 = resolved.find((r) => r.slot === 1);
    if (!slot1 && resolved.length === 0) {
      return { spec: { approver_kind: "none", approver_user_id: null, approver_role: null, broken: false }, source: "general", condition_key: null, claim_override: false };
    }
    const fromRule = await db.query<StoredApproverSpec>(
      `SELECT approver_kind, approver_user_id::text, approver_role, broken FROM ork_approval_rules WHERE action_code=$1`,
      [actionCode],
    );
    const spec = fromRule.rows[0] ?? { approver_kind: "role" as const, approver_user_id: null, approver_role: "ork_specialist", broken: false };
    return { spec, source: "general", condition_key: null, claim_override: false };
  }
  const amount = claim.amount_estimate !== null ? Number(claim.amount_estimate) : null;
  const repeatHints = await secondApproverReasons(db, claim as never, "", amount, settings);
  const resolved = await resolveApprovers(db, {
    claimId: claim.id,
    category: claim.category,
    actionCode,
    stage: "",
    clientGuid: claim.lk_client_guid,
    amount,
    thresholdRub: settings.thresholdRub,
    clientIsTop: claim.client_is_top,
    clientIsKey: claim.client_is_key,
    repeatReasons: repeatHints,
  });
  const second = resolved.find((r) => r.slot === 2);
  if (!second) {
    return { spec: { approver_kind: "none", approver_user_id: null, approver_role: null, broken: false }, source: "none", condition_key: null, claim_override: false };
  }
  const condition_key = ["threshold", "top_key", "repeat"].includes(second.reason) ? second.reason : null;
  const secondRule = await db.query<StoredApproverSpec>(
    `SELECT approver_kind, approver_user_id::text, approver_role, FALSE AS broken FROM ork_approval_second_rule WHERE id=1`,
  );
  const spec = secondRule.rows[0] ?? { approver_kind: "role", approver_user_id: null, approver_role: "rop", broken: false };
  if (condition_key) {
    return { spec, source: "condition", condition_key, claim_override: false };
  }
  return { spec, source: "general", condition_key: null, claim_override: false };
}

function listStagesForPath(claim: ClaimRow, historyStages: string[]): Array<{ stage: string; branch_hint: "mechanical" | "factory" | null }> {
  const scale = buildClaimStageScale({
    currentStage: claim.stage,
    claimType: claim.claim_type,
    category: claim.category,
    history: historyStages.map((s) => ({ stage: s, reached_at: "", agent_code: null, agent_title: null })),
    catalog: [],
  });
  const out: Array<{ stage: string; branch_hint: "mechanical" | "factory" | null }> = [];
  const mList = getOrkBranchMCodes().length ? getOrkBranchMCodes() : ["M1", "M2", "M3", "M4", "M5"];
  const fList = getOrkBranchFCodes().length ? getOrkBranchFCodes() : ["F1", "F2", "F3", "F4", "F5"];
  for (const step of scale) {
    if (step.kind === "main" && step.code !== "BRANCH" && !step.code.includes("/")) {
      out.push({ stage: step.code, branch_hint: null });
      continue;
    }
    if (step.kind !== "branch" || !step.branch) continue;
    const v = step.branch.variant;
    if (v === "M") {
      for (const s of step.branch.sub_codes) out.push({ stage: s, branch_hint: null });
    } else if (v === "F") {
      for (const s of step.branch.sub_codes) out.push({ stage: s, branch_hint: null });
    } else {
      for (const s of mList) out.push({ stage: s, branch_hint: "mechanical" });
      for (const s of fList) out.push({ stage: s, branch_hint: "factory" });
    }
  }
  return out;
}

function stageState(claim: ClaimRow, stage: string, history: Set<string>): "done" | "current" | "ahead" {
  const cur = claim.stage ?? "";
  if (cur === stage) return "current";
  if (history.has(stage)) return "done";
  return "ahead";
}

function actionCodesForClaimStage(claim: ClaimRow, stage: string): string[] {
  if (stage === "M5") {
    return [claim.client_is_top || claim.client_is_key ? "M5_KEY" : "M5_REGULAR"];
  }
  const code = actionCodeForClaim({
    category: claim.category,
    clientIsTop: claim.client_is_top,
    clientIsKey: claim.client_is_key,
    stage,
  });
  return [code];
}

async function loadActionRequiresApproval(db: Db, actionCode: string): Promise<boolean> {
  const r = await db.query<{ requires_approval: boolean; approver_kind: string }>(
    `SELECT a.requires_approval, COALESCE(r.approver_kind, 'role') AS approver_kind
       FROM ork_approval_actions a
       LEFT JOIN ork_approval_rules r ON r.action_code = a.code
      WHERE a.code = $1`,
    [actionCode],
  );
  const row = r.rows[0];
  if (!row) return false;
  return row.requires_approval !== false && row.approver_kind !== "none";
}

export async function getClaimApprovalRoute(pool: Pool, claimId: string, actor: OrkActor) {
  const claim = await loadClaim(pool, claimId);
  if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  const settings = await loadOrkSettings(pool);
  const events = await pool.query<{ kind: string; payload: unknown; agent_code: string | null; created_at: Date }>(
    `SELECT kind, payload, agent_code, created_at FROM ork_claim_events WHERE claim_id=$1::uuid ORDER BY created_at ASC`,
    [claimId],
  );
  const history = buildClaimStageHistory(events.rows, [], claim.category);
  const historySet = new Set(history.map((h) => h.stage));
  const users = await pool.query<{ id: string; full_name: string }>(
    `SELECT id::text, full_name FROM users WHERE status='active' ORDER BY full_name LIMIT 800`,
  );
  const userMap = new Map(users.rows.map((u) => [u.id, u.full_name]));
  const overrides = await pool.query<{ action_code: string; slot: number }>(
    `SELECT action_code, slot FROM ork_claim_approval_route WHERE claim_id=$1::uuid`,
    [claimId],
  );
  const overrideCount = overrides.rowCount ?? 0;
  const canEdit = canEditClaimApprovalRoute(actor) && !claim.closed_at;
  const readOnly = !canEdit;
  const stages = listStagesForPath(claim, history.map((h) => h.stage));
  const decided = await pool.query<{
    action_code: string | null;
    stage: string;
    status: string;
    approvers: Array<{ name: string; decision: string | null }>;
  }>(
    `SELECT a.action_code, a.stage, a.status,
            COALESCE((SELECT json_agg(json_build_object('name', u.full_name, 'decision', aa.decision))
               FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id WHERE aa.approval_id=a.id), '[]'::json) AS approvers
       FROM ork_approvals a WHERE a.claim_id=$1::uuid AND a.status IN ('decided', 'pending') ORDER BY a.created_at`,
    [claimId],
  );
  const steps: RouteStepView[] = [];
  for (const st of stages) {
    for (const actionCode of actionCodesForClaimStage(claim, st.stage)) {
      const needs = await loadActionRequiresApproval(pool, actionCode);
      const slot1Eff = await effectiveSlotSpec(pool, claim, actionCode, 1, settings);
      const slot2Eff = await effectiveSlotSpec(pool, claim, actionCode, 2, settings);
      if (!needs && slot1Eff.spec.approver_kind === "none" && slot2Eff.spec.approver_kind === "none") continue;
      const state = stageState(claim, st.stage, historySet);
      const pendingApproval = decided.rows.find((a) => a.action_code === actionCode && a.status === "pending");
      const doneApproval = decided.rows.find((a) => a.action_code === actionCode && a.status === "decided");
      let decided_summary: string | null = null;
      if (state === "done" && doneApproval) {
        const parts = (doneApproval.approvers as Array<{ name: string; decision: string | null }>)
          .filter((x) => x.decision)
          .map((x) => `${x.name.split(" ")[0]} ${x.name.split(" ")[1]?.[0] ?? ""}. · ${x.decision === "ok" ? "ок" : x.decision}`);
        if (parts.length) decided_summary = parts.join(", ");
      }
      const slots: RouteSlotView[] = [];
      for (const slot of [1, 2] as const) {
        const eff = slot === 1 ? slot1Eff : slot2Eff;
        if (slot === 2 && eff.spec.approver_kind === "none") continue;
        const broken = await evaluateStoredRuleBroken(pool, eff.spec, claim.lk_client_guid);
        slots.push({
          slot,
          approver_kind: eff.spec.approver_kind,
          approver_user_id: eff.spec.approver_user_id,
          approver_role: eff.spec.approver_role,
          display_name: displayForSpec(eff.spec, userMap),
          source: eff.source,
          source_label: sourceLabel(eff.source, claim.category, eff.condition_key),
          claim_override: eff.claim_override,
          broken,
          condition_key: eff.condition_key,
        });
      }
      const state_label =
        state === "done"
          ? "пройден"
          : state === "current" && pendingApproval
            ? "сейчас · ждёт ответа"
            : state === "current"
              ? "сейчас"
              : "впереди";
      steps.push({
        action_code: actionCode,
        stage_code: st.stage,
        stage_short: orkStageScaleShortTitle(st.stage),
        branch_hint: st.branch_hint,
        state,
        state_label,
        slots,
        decided_summary: state === "done" && readOnly ? decided_summary : state === "done" ? decided_summary : null,
        can_edit: canEdit && state !== "done",
      });
    }
  }
  const pendingCount = (await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_approvals a
      JOIN ork_approval_approvers aa ON aa.approval_id=a.id
     WHERE a.claim_id=$1::uuid AND a.status='pending' AND aa.decision IS NULL AND NOT aa.closed_without_decision`,
    [claimId],
  )).rows[0]?.n ?? "0";
  return {
    steps,
    override_count: overrideCount,
    pending_requests: Number(pendingCount),
    can_edit: canEdit,
    read_only: readOnly || !canEditClaimApprovalRoute(actor),
    closed: Boolean(claim.closed_at),
  };
}

async function assertClaimRouteEditable(pool: Pool, claimId: string, actor: OrkActor): Promise<ClaimRow> {
  if (!canEditClaimApprovalRoute(actor)) throw new OrkError(403, "FORBIDDEN", "Нет прав менять путь согласования.");
  const claim = await loadClaim(pool, claimId);
  if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  if (claim.closed_at) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
  return claim;
}

function specFromBody(body: Record<string, unknown>): StoredApproverSpec {
  const kind = body.approver_kind ?? body.approverKind;
  if (kind !== "none" && kind !== "user" && kind !== "role") {
    throw new OrkValidationError("Укажите тип согласующего.");
  }
  assertApprovalApproverBody({
    approverKind: kind as "none" | "user" | "role",
    approverUserId: typeof body.approver_user_id === "string" ? body.approver_user_id : null,
    approverRole: typeof body.approver_role === "string" ? body.approver_role : null,
  });
  return {
    approver_kind: kind as StoredApproverSpec["approver_kind"],
    approver_user_id: typeof body.approver_user_id === "string" ? body.approver_user_id : null,
    approver_role: typeof body.approver_role === "string" ? body.approver_role : null,
    broken: false,
  };
}

async function writeRouteEvent(
  db: Db,
  claimId: string,
  actor: OrkActor,
  text: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
     VALUES ($1::uuid, 'approval_route_changed', $2, $3::uuid, $4, $5::jsonb)`,
    [claimId, text, actor.userId, actor.fullName, JSON.stringify(payload)],
  );
}

async function reassignOpenApproval(
  pool: Pool,
  claim: ClaimRow,
  actionCode: string,
  slot: 1 | 2,
  newUserIds: string[],
): Promise<boolean> {
  const pending = await pool.query<{ id: string; question: string; due_at: Date | null; stage: string }>(
    `SELECT id, question, due_at, stage FROM ork_approvals
      WHERE claim_id=$1::uuid AND action_code=$2 AND status='pending' ORDER BY created_at DESC LIMIT 1`,
    [claim.id, actionCode],
  );
  const approval = pending.rows[0];
  if (!approval) return false;
  const oldRows = await pool.query<{ user_id: string }>(
    `SELECT user_id::text FROM ork_approval_approvers
      WHERE approval_id=$1 AND approver_slot=$2 AND decision IS NULL AND NOT closed_without_decision`,
    [approval.id, slot],
  );
  const newId = newUserIds[0];
  if (!newId) return false;
  if (oldRows.rows.some((r) => r.user_id === newId)) return false;
  await pool.query(
    `UPDATE ork_approval_approvers SET closed_without_decision=TRUE, closed_note='Переназначено'
      WHERE approval_id=$1 AND approver_slot=$2 AND decision IS NULL`,
    [approval.id, slot],
  );
  const prof = await pool.query<{ ork_role: string | null; effective_b24_user_id: string | null }>(
    `SELECT p.ork_role, ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id
       FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active WHERE u.id=$1::uuid`,
    [newId],
  );
  if (!prof.rows[0]?.effective_b24_user_id) throw new OrkError(422, "APPROVER_NOT_FOUND", "У согласующего нет ID Б24.");
  await pool.query(
    `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason, approver_slot)
     VALUES ($1, $2::uuid, $3, 'rule', $4)
     ON CONFLICT (approval_id, user_id) DO UPDATE SET approver_slot=EXCLUDED.approver_slot, closed_without_decision=FALSE, closed_note=NULL`,
    [approval.id, newId, prof.rows[0].ork_role, slot],
  );
  await editApprovalMessengerDeliveries(pool, approval.id, () => "Запрос переназначен другому согласующему.", new Set());
  await enqueueApprovalMessengerDeliveries(pool, approval.id);
  return true;
}

export async function putClaimApprovalRouteStep(
  pool: Pool,
  claimId: string,
  actionCode: string,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ message: string; reassigned: boolean }> {
  const claim = await assertClaimRouteEditable(pool, claimId, actor);
  const slot1 = body.slot1 as Record<string, unknown> | undefined;
  const slot2 = body.slot2 as Record<string, unknown> | undefined;
  if (!slot1 && !slot2) throw new OrkValidationError("Укажите slot1 и/или slot2.");
  let reassigned = false;
  if (slot1) {
    const spec = specFromBody(slot1);
    const prior = await loadClaimRouteSlot(pool, claimId, actionCode, 1);
    await pool.query(
      `INSERT INTO ork_claim_approval_route (claim_id, action_code, slot, approver_kind, approver_user_id, approver_role, updated_at, updated_by)
       VALUES ($1::uuid, $2, 1, $3, $4::uuid, $5, NOW(), $6::uuid)
       ON CONFLICT (claim_id, action_code, slot) DO UPDATE SET
         approver_kind=EXCLUDED.approver_kind, approver_user_id=EXCLUDED.approver_user_id,
         approver_role=EXCLUDED.approver_role, updated_at=NOW(), updated_by=EXCLUDED.updated_by`,
      [claimId, actionCode, spec.approver_kind, spec.approver_user_id, spec.approver_role, actor.userId],
    );
    const settings = await loadOrkSettings(pool);
    const resolved = await resolveApprovers(pool, {
      claimId,
      category: claim.category,
      actionCode,
      stage: "",
      clientGuid: claim.lk_client_guid,
      amount: claim.amount_estimate !== null ? Number(claim.amount_estimate) : null,
      thresholdRub: settings.thresholdRub,
      clientIsTop: claim.client_is_top,
      clientIsKey: claim.client_is_key,
      repeatReasons: [],
    });
    const ids = resolved.filter((r) => r.slot === 1).map((r) => r.userId);
    reassigned = await reassignOpenApproval(pool, claim, actionCode, 1, ids) || reassigned;
    await writeRouteEvent(pool, claimId, actor, `Путь: ${actionCode}, слот 1`, {
      action_code: actionCode,
      slot: 1,
      before: prior,
      after: spec,
    });
  }
  if (slot2) {
    const spec = specFromBody(slot2);
    const prior = await loadClaimRouteSlot(pool, claimId, actionCode, 2);
    await pool.query(
      `INSERT INTO ork_claim_approval_route (claim_id, action_code, slot, approver_kind, approver_user_id, approver_role, updated_at, updated_by)
       VALUES ($1::uuid, $2, 2, $3, $4::uuid, $5, NOW(), $6::uuid)
       ON CONFLICT (claim_id, action_code, slot) DO UPDATE SET
         approver_kind=EXCLUDED.approver_kind, approver_user_id=EXCLUDED.approver_user_id,
         approver_role=EXCLUDED.approver_role, updated_at=NOW(), updated_by=EXCLUDED.updated_by`,
      [claimId, actionCode, spec.approver_kind, spec.approver_user_id, spec.approver_role, actor.userId],
    );
    const settings = await loadOrkSettings(pool);
    const amount = claim.amount_estimate !== null ? Number(claim.amount_estimate) : null;
    const repeatHints = await secondApproverReasons(pool, claim as never, "", amount, settings);
    const resolved = await resolveApprovers(pool, {
      claimId,
      category: claim.category,
      actionCode,
      stage: "",
      clientGuid: claim.lk_client_guid,
      amount,
      thresholdRub: settings.thresholdRub,
      clientIsTop: claim.client_is_top,
      clientIsKey: claim.client_is_key,
      repeatReasons: repeatHints,
    });
    const ids = resolved.filter((r) => r.slot === 2).map((r) => r.userId);
    reassigned = await reassignOpenApproval(pool, claim, actionCode, 2, ids) || reassigned;
    await writeRouteEvent(pool, claimId, actor, `Путь: ${actionCode}, слот 2`, {
      action_code: actionCode,
      slot: 2,
      before: prior,
      after: spec,
    });
  }
  const msg = reassigned
    ? `№${claim.claim_no}, ${actionCode}: открытый запрос переназначен.`
    : `№${claim.claim_no}, ${actionCode}: действует только в этой рекламации.`;
  return { message: msg, reassigned };
}

export async function deleteClaimApprovalRouteStep(
  pool: Pool,
  claimId: string,
  actionCode: string,
  actor: OrkActor,
  slot?: 1 | 2,
): Promise<{ message: string }> {
  await assertClaimRouteEditable(pool, claimId, actor);
  if (slot) {
    await pool.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid AND action_code=$2 AND slot=$3`, [claimId, actionCode, slot]);
  } else {
    await pool.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid AND action_code=$2`, [claimId, actionCode]);
  }
  await writeRouteEvent(pool, claimId, actor, `Сброс пути: ${actionCode}${slot ? ` слот ${slot}` : ""}`, { action_code: actionCode, slot: slot ?? null });
  const claim = await loadClaim(pool, claimId);
  return { message: `№${claim?.claim_no ?? ""}: шаг возвращён по правилам.` };
}

export async function deleteClaimApprovalRouteAll(pool: Pool, claimId: string, actor: OrkActor): Promise<{ message: string }> {
  const claim = await assertClaimRouteEditable(pool, claimId, actor);
  await pool.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
  await writeRouteEvent(pool, claimId, actor, "Сброшен весь путь согласования", {});
  return { message: `№${claim.claim_no}: путь согласования возвращён по общим правилам.` };
}

export async function listCategoryRulesForAction(pool: Pool, actionCode: string) {
  const r = await pool.query(
    `SELECT category, approver_kind, approver_user_id::text, approver_role, broken
       FROM ork_approval_category_rules WHERE action_code = $1`,
    [actionCode],
  );
  const map: Record<string, StoredApproverSpec | null> = {};
  for (const c of ORK_APPROVAL_CATEGORIES) map[c] = null;
  for (const row of r.rows) {
    map[row.category as OrkApprovalCategory] = {
      approver_kind: row.approver_kind,
      approver_user_id: row.approver_user_id,
      approver_role: row.approver_role,
      broken: row.broken,
    };
  }
  return map;
}

export async function upsertCategoryApprovalRule(
  pool: Pool,
  actorUserId: string,
  actionCode: string,
  category: OrkApprovalCategory,
  body: Record<string, unknown>,
): Promise<void> {
  if (!ORK_APPROVAL_CATEGORIES.includes(category)) {
    throw new OrkValidationError("category: VH | MK | NP | HW | SRV.");
  }
  const prior = await pool.query(`SELECT * FROM ork_approval_category_rules WHERE action_code=$1 AND category=$2`, [actionCode, category]);
  const spec = specFromBody(body);
  const broken = await evaluateStoredRuleBroken(pool, spec, null);
  await pool.query(
    `INSERT INTO ork_approval_category_rules (action_code, category, approver_kind, approver_user_id, approver_role, broken, updated_at, updated_by)
     VALUES ($1, $2, $3, $4::uuid, $5, $6, NOW(), $7::uuid)
     ON CONFLICT (action_code, category) DO UPDATE SET
       approver_kind=EXCLUDED.approver_kind, approver_user_id=EXCLUDED.approver_user_id,
       approver_role=EXCLUDED.approver_role, broken=EXCLUDED.broken, updated_at=NOW(), updated_by=EXCLUDED.updated_by`,
    [actionCode, category, spec.approver_kind, spec.approver_user_id, spec.approver_role, broken, actorUserId],
  );
  await pool.query(
    `INSERT INTO ork_approval_rule_audit (actor_user_id, target, category, before, after)
     VALUES ($1::uuid, $2, $3, $4::jsonb, $5::jsonb)`,
    [actorUserId, actionCode, category, JSON.stringify(prior.rows[0] ?? {}), JSON.stringify(spec)],
  );
}

export async function deleteCategoryApprovalRule(
  pool: Pool,
  actorUserId: string,
  actionCode: string,
  category: OrkApprovalCategory,
): Promise<void> {
  const prior = await pool.query(`SELECT * FROM ork_approval_category_rules WHERE action_code=$1 AND category=$2`, [actionCode, category]);
  await pool.query(`DELETE FROM ork_approval_category_rules WHERE action_code=$1 AND category=$2`, [actionCode, category]);
  if (prior.rowCount) {
    await pool.query(
      `INSERT INTO ork_approval_rule_audit (actor_user_id, target, category, before, after)
       VALUES ($1::uuid, $2, $3, $4::jsonb, '{}'::jsonb)`,
      [actorUserId, actionCode, category, JSON.stringify(prior.rows[0])],
    );
  }
}

export async function deleteCategoryRulesForAction(pool: Pool, actorUserId: string, actionCode: string): Promise<void> {
  const prior = await pool.query(`SELECT * FROM ork_approval_category_rules WHERE action_code=$1`, [actionCode]);
  await pool.query(`DELETE FROM ork_approval_category_rules WHERE action_code=$1`, [actionCode]);
  for (const row of prior.rows) {
    await pool.query(
      `INSERT INTO ork_approval_rule_audit (actor_user_id, target, category, before, after)
       VALUES ($1::uuid, $2, $3, $4::jsonb, '{}'::jsonb)`,
      [actorUserId, actionCode, row.category, JSON.stringify(row)],
    );
  }
}