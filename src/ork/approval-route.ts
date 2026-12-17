import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";
import { OrkValidationError } from "./validate";
import type { OrkActor } from "./access";
import { canEditClaimApprovalRoute } from "./access";
import { assertApprovalApproverBody, listApproverOptions } from "./approval-settings";
import {
  evaluateStoredRuleBroken,
  loadClaimRouteSlot,
  loadSecondRule,
  ORK_APPROVAL_CATEGORIES,
  resolveApproversWithMeta,
  resolvePrimaryRule,
  approversTargetsBySlot,
  ensureEscalationApprovers,
  approverReasonForDb,
  type ResolvedApprover,
  type StoredApproverSpec,
  type SecondRuleRow,
} from "./approval-resolve";
import type { OrkApprovalCategory } from "./approval-resolve";
import { buildClaimStageHistory, buildClaimStageScale, detectBranchVariant } from "./claim-stage-scale";
import { detectAutoApprovalNone } from "./approval-auto";
import { orkStageScaleShortTitle, orkStageTitle } from "./stage-catalog";
import { getOrkBranchFCodes, getOrkBranchMCodes } from "./stage-registry";
import {
  secondApproverReasons,
  withTx,
  loadOrkSettings,
  finalizePendingApprovalFromDecisions,
  throwIfPgLockConflict,
  type ApprovalFinalizeFromDecisions,
  type OrkSettings,
} from "./service";
import { attemptAgentDelivery } from "./agent-webhook";
import { LK_POSITION_OPTIONS } from "./approval-settings";
import { enqueueApprovalMessengerDeliveries } from "./messenger/delivery";
import { editApprovalMessengerDeliveries } from "./messenger/edit-deliveries";
import { maybeSendAdminCopy } from "./admin-copy";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";
import { formatRub, shortPersonName, toMskIso, toMskShort } from "./format";
import { enqueueAgentEvent, buildDeliveryId } from "./agent-webhook";
import { writeOrkAudit } from "./audit";

type Db = Pool | PoolClient;

export type RouteSlotSource =
  | "claim"
  | "category"
  | "general"
  | "condition"
  | "none"
  | "pending";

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
  action_title: string;
  branch_hint: "mechanical" | "factory" | null;
  state: "done" | "current" | "ahead";
  state_label: string;
  slots: RouteSlotView[];
  decided_summary: string | null;
  can_edit: boolean;
  has_slot2: boolean;
  has_claim_override?: boolean;
  has_open_request?: boolean;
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

type ActionRow = {
  code: string;
  stage_code: string | null;
  title: string;
  requires_approval: boolean;
  approver_kind: string;
};

type PreloadedRules = {
  claimRoutes: Map<string, Map<1 | 2, StoredApproverSpec>>;
  categoryRules: Map<string, StoredApproverSpec>;
  generalRules: Map<string, StoredApproverSpec>;
  secondRule: SecondRuleRow;
  secondFlags: Map<string, { on_threshold: boolean; on_top_or_key: boolean; on_repeat: boolean }>;
};

export function formatRouteStepLabel(actionCode: string, stageCode: string): string {
  const short = orkStageScaleShortTitle(stageCode);
  return `${stageCode} ${short}`.trim();
}

async function loadClaim(db: Db, claimId: string, lock = false): Promise<ClaimRow | null> {
  const r = await db.query<ClaimRow>(
    `SELECT id::text, claim_no, category, claim_type, stage, client_is_top, client_is_key,
            amount_estimate::text, repeat_of::text[], lk_client_guid::text, closed_at, test_mode
       FROM ork_claims WHERE id = $1::uuid ${lock ? "FOR UPDATE" : ""}`,
    [claimId],
  );
  return r.rows[0] ?? null;
}

async function assertOrkActionExists(db: Db, actionCode: string): Promise<ActionRow> {
  const r = await db.query<ActionRow>(
    `SELECT a.code, a.stage_code, a.title, a.requires_approval, COALESCE(r.approver_kind, 'role') AS approver_kind
       FROM ork_approval_actions a
       LEFT JOIN ork_approval_rules r ON r.action_code = a.code
      WHERE a.code = $1 AND a.section = 'ork'`,
    [actionCode],
  );
  const row = r.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Действие согласования не найдено.");
  return row;
}

function displayForSpec(spec: StoredApproverSpec, users: Map<string, string>, slot?: 1 | 2): string {
  if (spec.approver_kind === "none") return slot === 2 ? "Без второго" : "Без подтверждения";
  if (spec.approver_kind === "user" && spec.approver_user_id) {
    return users.get(spec.approver_user_id) ?? "Сотрудник";
  }
  if (spec.approver_kind === "role" && spec.approver_role) {
    return LK_POSITION_OPTIONS.find((p) => p.code === spec.approver_role)?.label ?? spec.approver_role;
  }
  return "—";
}

function sourceLabel(
  source: RouteSlotSource,
  category: string | null,
  conditionKey: string | null | undefined,
  thresholdRub: number,
): string {
  if (source === "general") return "общее правило";
  if (source === "category" && category) {
    const labels: Record<string, string> = {
      VH: "ВХ",
      MK: "МК",
      NP: "НП",
      HW: "Фурнитура",
      SRV: "Доставка и установка",
    };
    return `правило: ${labels[category] ?? category}`;
  }
  if (source === "claim") return "только в этой рекламации";
  if (source === "condition" && conditionKey === "threshold") {
    return `второй: сумма выше ${formatRub(thresholdRub)}`;
  }
  if (source === "condition" && conditionKey === "top_key") return "второй: ТОП-клиент";
  if (source === "condition" && conditionKey === "repeat") return "второй: повтор";
  if (source === "none") return "";
  return "";
}

async function effectiveSlot1(
  db: Db,
  claim: ClaimRow,
  actionCode: string,
  pre: PreloadedRules,
  clientGuid: string | null,
): Promise<{ spec: StoredApproverSpec; source: RouteSlotSource; condition_key: null; claim_override: boolean }> {
  const claimSlot = pre.claimRoutes.get(actionCode)?.get(1);
  if (claimSlot) {
    return { spec: claimSlot, source: "claim", condition_key: null, claim_override: true };
  }
  if (claim.category) {
    const cat = pre.categoryRules.get(actionCode);
    if (cat) {
      const broken = await evaluateStoredRuleBroken(db, cat, clientGuid);
      if (!broken) {
        return { spec: cat, source: "category", condition_key: null, claim_override: false };
      }
    }
  }
  const general = pre.generalRules.get(actionCode) ?? {
    approver_kind: "none" as const,
    approver_user_id: null,
    approver_role: null,
    broken: false,
  };
  return { spec: general, source: "general", condition_key: null, claim_override: false };
}

async function effectiveSlot2(
  db: Db,
  claim: ClaimRow,
  actionCode: string,
  pre: PreloadedRules,
  settings: OrkSettings,
): Promise<{ spec: StoredApproverSpec; source: RouteSlotSource; condition_key: string | null; claim_override: boolean }> {
  const claimSecond = pre.claimRoutes.get(actionCode)?.get(2);
  if (claimSecond) {
    if (claimSecond.approver_kind === "none") {
      return { spec: claimSecond, source: "claim", condition_key: null, claim_override: true };
    }
    const broken = await evaluateStoredRuleBroken(db, claimSecond, claim.lk_client_guid);
    if (!broken) {
      return { spec: claimSecond, source: "claim", condition_key: null, claim_override: true };
    }
  }
  const amount = claim.amount_estimate !== null ? Number(claim.amount_estimate) : null;
  const repeatHints = await secondApproverReasons(db, claim as never, "", amount, settings);
  const flags = pre.secondFlags.get(actionCode);
  const secondRule = pre.secondRule;
  const secondReasons: string[] = [];
  const allowSecond = flags && (flags.on_threshold || flags.on_top_or_key || flags.on_repeat);
  if (allowSecond && flags.on_threshold && amount !== null && amount >= settings.thresholdRub) {
    secondReasons.push("threshold");
  }
  if (allowSecond && flags.on_top_or_key && (claim.client_is_top || claim.client_is_key)) {
    secondReasons.push("top_key");
  }
  if (allowSecond && flags.on_repeat && (repeatHints.length > 0 || claim.repeat_of.length > 0)) {
    secondReasons.push("repeat");
  }
  if (!secondReasons.length) {
    return {
      spec: { approver_kind: "none", approver_user_id: null, approver_role: null, broken: false },
      source: "none",
      condition_key: null,
      claim_override: false,
    };
  }
  const spec: StoredApproverSpec = {
    approver_kind: secondRule.approver_kind as StoredApproverSpec["approver_kind"],
    approver_user_id: secondRule.approver_user_id,
    approver_role: secondRule.approver_role,
    broken: false,
  };
  const condition_key = secondReasons[0] ?? null;
  return { spec, source: "condition", condition_key, claim_override: false };
}

function actionCodesForStage(
  claim: ClaimRow,
  stage: string,
  actionsByStage: Map<string, ActionRow[]>,
): string[] {
  if (stage === "M5") {
    const code = claim.client_is_top || claim.client_is_key ? "M5_KEY" : "M5_REGULAR";
    const rows = actionsByStage.get("M5") ?? [];
    return rows.some((a) => a.code === code) ? [code] : [];
  }
  const rows = actionsByStage.get(stage) ?? [];
  const out: string[] = [];
  for (const a of rows) {
    if (a.code === "DECISION") continue;
    if (a.code.startsWith("SRV_")) {
      if (claim.category === "SRV" && stage === "P4" && a.code === "SRV_P4") out.push(a.code);
      continue;
    }
    if (claim.category === "SRV" && stage === "P4") continue;
    out.push(a.code);
  }
  return out;
}

function listStagesForPath(
  claim: ClaimRow,
  historyStages: string[],
): Array<{ stage: string; branch_hint: "mechanical" | "factory" | null }> {
  const historyEntries = historyStages.map((s) => ({
    stage: s,
    reached_at: "",
    agent_code: null,
    agent_title: null,
  }));
  const scale = buildClaimStageScale({
    currentStage: claim.stage,
    claimType: claim.claim_type,
    category: claim.category,
    history: historyEntries,
    catalog: [],
  });
  const mList = getOrkBranchMCodes().length ? getOrkBranchMCodes() : ["M1", "M2", "M3", "M4", "M5"];
  const fList = getOrkBranchFCodes().length ? getOrkBranchFCodes() : ["F1", "F2", "F3", "F4", "F5"];
  const out: Array<{ stage: string; branch_hint: "mechanical" | "factory" | null }> = [];
  const seen = new Set<string>();
  const pushStage = (stage: string, branch_hint: "mechanical" | "factory" | null) => {
    if (seen.has(stage)) return;
    seen.add(stage);
    out.push({ stage, branch_hint });
  };
  for (const step of scale) {
    if (step.kind === "main" && step.code !== "BRANCH" && !step.code.includes("–")) {
      pushStage(step.code, null);
      continue;
    }
    if (step.kind !== "branch" || !step.branch) continue;
    const v = step.branch.variant;
    if (v === "M") {
      for (const s of step.branch.sub_codes) pushStage(s, null);
    } else if (v === "F") {
      for (const s of step.branch.sub_codes) pushStage(s, null);
    } else {
      const chosen = detectBranchVariant({
        claimType: claim.claim_type,
        currentStage: claim.stage,
        historyStages,
      });
      if (chosen === "M") {
        for (const s of mList) pushStage(s, "mechanical");
      } else if (chosen === "F") {
        for (const s of fList) pushStage(s, "factory");
      }
    }
  }
  return out;
}

function mergePathStagesForExtraActions(
  claim: ClaimRow,
  historyStages: string[],
  base: Array<{ stage: string; branch_hint: "mechanical" | "factory" | null }>,
  extraActionCodes: Iterable<string>,
  actionMeta: Map<string, ActionRow>,
): Array<{ stage: string; branch_hint: "mechanical" | "factory" | null }> {
  const mList = getOrkBranchMCodes().length ? getOrkBranchMCodes() : ["M1", "M2", "M3", "M4", "M5"];
  const fList = getOrkBranchFCodes().length ? getOrkBranchFCodes() : ["F1", "F2", "F3", "F4", "F5"];
  const inPath = new Set(base.map((s) => s.stage));
  const extras: Array<{ stage: string; branch_hint: "mechanical" | "factory" | null }> = [];
  for (const code of extraActionCodes) {
    const meta = actionMeta.get(code);
    const stage = (meta?.stage_code ?? "").trim();
    if (!stage || inPath.has(stage)) continue;
    const branch_hint = mList.includes(stage) ? "mechanical" : fList.includes(stage) ? "factory" : null;
    extras.push({ stage, branch_hint });
    inPath.add(stage);
  }
  if (!extras.length) return base;
  const fullOrder = listStagesForPath(
    { ...claim, stage: claim.stage },
    [...historyStages, ...extras.map((e) => e.stage)],
  ).map((s) => s.stage);
  const orderIdx = new Map(fullOrder.map((s, i) => [s, i]));
  const merged = [...base, ...extras];
  merged.sort((a, b) => (orderIdx.get(a.stage) ?? 999) - (orderIdx.get(b.stage) ?? 999));
  return merged;
}

function stageState(
  claim: ClaimRow,
  stage: string,
  history: Set<string>,
  stageOrder: string[],
): "done" | "current" | "ahead" {
  const cur = claim.stage ?? "";
  if (cur === stage) return "current";
  const curIdx = stageOrder.indexOf(cur);
  const stIdx = stageOrder.indexOf(stage);
  if (curIdx >= 0 && stIdx >= 0) {
    if (stIdx < curIdx) return "done";
    if (stIdx > curIdx) return "ahead";
  }
  if (history.has(stage)) return "done";
  return "ahead";
}

function applicableActionCodes(
  claim: ClaimRow,
  pathStages: Array<{ stage: string }>,
  actionsByStage: Map<string, ActionRow[]>,
): Set<string> {
  const codes = new Set<string>();
  for (const st of pathStages) {
    for (const code of actionCodesForStage(claim, st.stage, actionsByStage)) codes.add(code);
  }
  return codes;
}

async function preloadRules(db: Db, claim: ClaimRow): Promise<PreloadedRules> {
  const [claimRoutesRes, catRes, generalRes, secondRule, flagsRes] = await Promise.all([
    db.query<{ action_code: string; slot: number; approver_kind: string; approver_user_id: string | null; approver_role: string | null }>(
      `SELECT action_code, slot, approver_kind, approver_user_id::text, approver_role
         FROM ork_claim_approval_route WHERE claim_id = $1::uuid`,
      [claim.id],
    ),
    claim.category
      ? db.query<StoredApproverSpec & { action_code: string }>(
          `SELECT action_code, approver_kind, approver_user_id::text, approver_role, broken
             FROM ork_approval_category_rules WHERE category = $1`,
          [claim.category],
        )
      : Promise.resolve({ rows: [] as Array<StoredApproverSpec & { action_code: string }> }),
    db.query<StoredApproverSpec & { action_code: string }>(
      `SELECT action_code, approver_kind, approver_user_id::text, approver_role, broken FROM ork_approval_rules`,
    ),
    loadSecondRule(db),
    db.query<{ action_code: string; on_threshold: boolean; on_top_or_key: boolean; on_repeat: boolean }>(
      `SELECT action_code, on_threshold, on_top_or_key, on_repeat FROM ork_approval_second_flags`,
    ),
  ]);
  const claimRoutes = new Map<string, Map<1 | 2, StoredApproverSpec>>();
  for (const row of claimRoutesRes.rows) {
    const slot = row.slot as 1 | 2;
    const map = claimRoutes.get(row.action_code) ?? new Map();
    map.set(slot, {
      approver_kind: row.approver_kind as StoredApproverSpec["approver_kind"],
      approver_user_id: row.approver_user_id,
      approver_role: row.approver_role,
      broken: false,
    });
    claimRoutes.set(row.action_code, map);
  }
  const categoryRules = new Map<string, StoredApproverSpec>();
  for (const row of catRes.rows) {
    categoryRules.set(row.action_code, {
      approver_kind: row.approver_kind,
      approver_user_id: row.approver_user_id,
      approver_role: row.approver_role,
      broken: row.broken,
    });
  }
  const generalRules = new Map<string, StoredApproverSpec>();
  for (const row of generalRes.rows) {
    generalRules.set(row.action_code, {
      approver_kind: row.approver_kind as StoredApproverSpec["approver_kind"],
      approver_user_id: row.approver_user_id,
      approver_role: row.approver_role,
      broken: row.broken,
    });
  }
  const secondFlags = new Map<string, { on_threshold: boolean; on_top_or_key: boolean; on_repeat: boolean }>();
  for (const row of flagsRes.rows) {
    secondFlags.set(row.action_code, row);
  }
  return { claimRoutes, categoryRules, generalRules, secondRule, secondFlags };
}

export async function getClaimApprovalRoute(pool: Pool, claimId: string, actor: OrkActor) {
  const claim = await loadClaim(pool, claimId);
  if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  const settings = await loadOrkSettings(pool);
  const [eventsRes, actionsRes, usersRes, approvalsRes, pre] = await Promise.all([
    pool.query<{ kind: string; payload: unknown; agent_code: string | null; created_at: Date }>(
      `SELECT kind, payload, agent_code, created_at FROM ork_claim_events WHERE claim_id=$1::uuid ORDER BY created_at ASC`,
      [claimId],
    ),
    pool.query<ActionRow>(
      `SELECT a.code, a.stage_code, a.title, a.requires_approval, COALESCE(r.approver_kind, 'role') AS approver_kind
         FROM ork_approval_actions a
         LEFT JOIN ork_approval_rules r ON r.action_code = a.code
        WHERE a.section = 'ork'`,
    ),
    pool.query<{ id: string; full_name: string }>(
      `SELECT id::text, full_name FROM users WHERE status='active' ORDER BY full_name LIMIT 800`,
    ),
    pool.query<{
      id: string;
      action_code: string | null;
      stage: string;
      status: string;
      approvers: Array<{ name: string; decision: string | null }>;
      pending_live: Array<{ slot: number; name: string }> | null;
    }>(
      `SELECT a.id, a.action_code, a.stage, a.status,
              COALESCE((SELECT json_agg(json_build_object('name', u.full_name, 'decision', aa.decision))
                 FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id WHERE aa.approval_id=a.id), '[]'::json) AS approvers,
              (SELECT json_agg(json_build_object('slot', aa.approver_slot, 'name', u.full_name) ORDER BY aa.approver_slot)
                 FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id
                WHERE aa.approval_id=a.id AND NOT aa.closed_without_decision AND aa.decision IS NULL) AS pending_live
         FROM ork_approvals a WHERE a.claim_id=$1::uuid AND a.status IN ('decided', 'pending') ORDER BY a.created_at`,
      [claimId],
    ),
    preloadRules(pool, claim),
  ]);
  const history = buildClaimStageHistory(eventsRes.rows, [], claim.category);
  const historySet = new Set(history.map((h) => h.stage));
  const historyStages = history.map((h) => h.stage);
  const userMap = new Map(usersRes.rows.map((u) => [u.id, u.full_name]));
  const overrideCount = pre.claimRoutes.size;
  const canEdit = canEditClaimApprovalRoute(actor) && !claim.closed_at;
  const readOnly = !canEdit;

  const actionsByStage = new Map<string, ActionRow[]>();
  const actionMeta = new Map<string, ActionRow>();
  for (const a of actionsRes.rows) {
    actionMeta.set(a.code, a);
    if (a.stage_code) {
      const list = actionsByStage.get(a.stage_code) ?? [];
      list.push(a);
      actionsByStage.set(a.stage_code, list);
    }
  }

  const extraCodes = new Set<string>();
  for (const code of pre.claimRoutes.keys()) extraCodes.add(code);
  for (const ar of approvalsRes.rows) {
    if (ar.action_code) extraCodes.add(ar.action_code);
  }
  const pathStages = mergePathStagesForExtraActions(
    claim,
    historyStages,
    listStagesForPath(claim, historyStages),
    extraCodes,
    actionMeta,
  );
  const stageOrder = pathStages.map((s) => s.stage);
  const applicableCodes = applicableActionCodes(claim, pathStages, actionsByStage);
  const steps: RouteStepView[] = [];

  for (const st of pathStages) {
    const actionCodes = actionCodesForStage(claim, st.stage, actionsByStage);
    for (const actionCode of actionCodes) {
      const meta = actionMeta.get(actionCode);
      if (!meta) continue;
      const slot1Eff = await effectiveSlot1(pool, claim, actionCode, pre, claim.lk_client_guid);
      const slot2Eff = await effectiveSlot2(pool, claim, actionCode, pre, settings);
      const needs = meta.requires_approval !== false && meta.approver_kind !== "none";
      const pendingApproval = approvalsRes.rows.find((a) => a.action_code === actionCode && a.status === "pending");
      const pendingLive = pendingApproval?.pending_live ?? null;
      if (!needs && slot1Eff.spec.approver_kind === "none" && slot2Eff.spec.approver_kind === "none" && !pendingApproval) {
        continue;
      }
      const state = stageState(claim, st.stage, historySet, stageOrder);
      const doneApproval = approvalsRes.rows.find((a) => a.action_code === actionCode && a.status === "decided");
      let decided_summary: string | null = null;
      if (state === "done" && doneApproval) {
        const parts = (doneApproval.approvers as Array<{ name: string; decision: string | null }>)
          .filter((x) => x.decision)
          .map((x) => {
            const nm = x.name.split(" ");
            const dec =
              x.decision === "ok" ? "да" : x.decision === "no" ? "нет" : x.decision === "edit" ? "правка" : x.decision;
            return `${nm[0]} ${nm[1]?.[0] ?? ""}. · ${dec}`;
          });
        if (parts.length) decided_summary = parts.join(", ");
      }
      const slots: RouteSlotView[] = [];
      if (pendingLive && pendingLive.length) {
        for (const row of pendingLive) {
          slots.push({
            slot: row.slot as 1 | 2,
            approver_kind: "user",
            approver_user_id: null,
            approver_role: null,
            display_name: row.name,
            source: "pending",
            source_label: "",
            claim_override: false,
            broken: false,
            condition_key: null,
          });
        }
      } else {
        for (const slot of [1, 2] as const) {
          const eff = slot === 1 ? slot1Eff : slot2Eff;
          if (slot === 2 && eff.spec.approver_kind === "none" && eff.source === "none") continue;
          const broken = await evaluateStoredRuleBroken(pool, eff.spec, claim.lk_client_guid);
          slots.push({
            slot,
            approver_kind: eff.spec.approver_kind,
            approver_user_id: eff.spec.approver_user_id,
            approver_role: eff.spec.approver_role,
            display_name: displayForSpec(eff.spec, userMap, slot),
            source: eff.source,
            source_label: sourceLabel(eff.source, claim.category, eff.condition_key, settings.thresholdRub),
            claim_override: eff.claim_override,
            broken,
            condition_key: eff.condition_key,
          });
        }
      }
      const state_label =
        state === "done"
          ? "пройден"
          : state === "current" && pendingApproval
            ? "сейчас · ждёт ответа"
            : state === "current"
              ? "сейчас"
              : "";
      steps.push({
        action_code: actionCode,
        stage_code: st.stage,
        stage_short: orkStageScaleShortTitle(st.stage),
        action_title: meta.title,
        branch_hint: st.branch_hint,
        state,
        state_label,
        slots,
        decided_summary: state === "done" ? decided_summary : null,
        can_edit: canEdit && state !== "done",
        has_slot2: slots.some((s) => s.slot === 2),
        has_claim_override: pre.claimRoutes.has(actionCode),
        has_open_request: Boolean(pendingApproval),
      });
    }
  }

  const onPath = new Set(steps.map((s) => s.action_code));
  const addable_actions = actionsRes.rows
    .filter((a) => {
      if (!applicableCodes.has(a.code)) return false;
      if (onPath.has(a.code)) return false;
      if (a.code === "DECISION" || a.code.startsWith("SRV_DECISION")) return false;
      return a.requires_approval !== false || a.approver_kind === "none";
    })
    .map((a) => ({ code: a.code, title: a.title, stage_code: a.stage_code }));

  const pendingCount = (
    await pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approvals a
        JOIN ork_approval_approvers aa ON aa.approval_id=a.id
       WHERE a.claim_id=$1::uuid AND a.status='pending' AND aa.decision IS NULL AND NOT aa.closed_without_decision`,
      [claimId],
    )
  ).rows[0]?.n ?? "0";

  const approver_options = canEdit ? await listApproverOptions(pool) : null;

  return {
    steps,
    override_count: overrideCount,
    pending_requests: Number(pendingCount),
    can_edit: canEdit,
    read_only: readOnly || !canEditClaimApprovalRoute(actor),
    closed: Boolean(claim.closed_at),
    threshold_rub: settings.thresholdRub,
    addable_actions,
    approver_options,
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

function displayNameForEvent(spec: StoredApproverSpec | null, users: Map<string, string>, slot?: 1 | 2): string {
  if (!spec) return "—";
  return displayForSpec(spec, users, slot);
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

async function finalizePendingApprovalAutoOk(
  db: Db,
  approval: { id: string; stage: string; question: string; claim_id: string },
  claim: ClaimRow,
): Promise<void> {
  const now = new Date();
  await db.query(
    `UPDATE ork_approvals SET status='decided', decision='ok', decided_at=$2, awaiting_second=FALSE, updated_at=NOW() WHERE id=$1`,
    [approval.id, now],
  );
  await db.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_label, payload)
     VALUES ($1::uuid, 'approval_decision', $2, $3, 'Система', $4::jsonb)`,
    [
      claim.id,
      "Без подтверждения: путь согласования изменён",
      approval.id,
      JSON.stringify({ decision: "ok", auto: true, final: true }),
    ],
  );
  const task = await db.query<{ b24_task_id: string }>(`SELECT b24_task_id::text FROM ork_claims WHERE id=$1::uuid`, [claim.id]);
  await enqueueAgentEvent(db, buildDeliveryId(approval.id, "route_auto_ok"), "approval.decided", {
    event: "approval.decided",
    approval_id: approval.id,
    claim_b24_task_id: Number(task.rows[0]?.b24_task_id ?? 0),
    claim_no: claim.claim_no,
    test_mode: claim.test_mode,
    stage: approval.stage,
    stage_title: orkStageTitle(approval.stage),
    decision: "ok",
    comment: "",
    edited_draft_text: null,
    decided_by: { name: "Система", b24_id: null, role: "system" },
    decided_at: toMskIso(now),
    channel: "lk",
    auto_approval: true,
    question: approval.question,
    approvals: [],
  });
}

type SyncMessenger = {
  approvalId: string;
  removedUserIds: string[];
  newUserIds: string[];
  reassigned: boolean;
  autoClosed?: boolean;
  routeFinalized?: boolean;
  finalizeMeta?: ApprovalFinalizeFromDecisions;
  secondMergedIntoFirst?: boolean;
  promotedFromSecond?: boolean;
  secondOverlapDropped?: boolean;
  finalizeOutboxId?: string | null;
};

function routeApproverMayReopen(closedNote: string | null): boolean {
  return closedNote === "Переназначено" || closedNote === "Маршрут изменён";
}

function approverSpecKey(spec: {
  approver_kind: string;
  approver_user_id: string | null;
  approver_role: string | null;
}): string {
  return `${spec.approver_kind}|${spec.approver_user_id ?? ""}|${spec.approver_role ?? ""}`;
}

function claimRouteSpecSame(
  prior: StoredApproverSpec | null,
  effective: StoredApproverSpec,
  next: StoredApproverSpec,
): boolean {
  if (prior) return approverSpecKey(prior) === approverSpecKey(next);
  return approverSpecKey(effective) === approverSpecKey(next);
}

async function primarySlotExplicitNone(
  db: Db,
  claim: ClaimRow,
  actionCode: string,
  stageCode: string,
  clientGuid: string | null,
): Promise<boolean> {
  const primary = await resolvePrimaryRule(db, {
    claimId: claim.id,
    category: claim.category,
    actionCode,
    stage: stageCode,
    clientGuid,
  });
  return Boolean(
    primary
      && primary.spec.approver_kind === "none"
      && (primary.layer === "claim" || primary.layer === "category"),
  );
}

async function upsertOpenApproverRow(
  db: Db,
  approvalId: string,
  t: ResolvedApprover,
): Promise<"inserted" | "moved" | "reopened" | "unchanged"> {
  const prof = await db.query<{ ork_role: string | null }>(
    `SELECT p.ork_role FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active WHERE u.id=$1::uuid`,
    [t.userId],
  );
  const existing = await db.query<{
    approver_slot: number;
    decision: string | null;
    closed_without_decision: boolean;
    closed_note: string | null;
  }>(
    `SELECT approver_slot, decision, closed_without_decision, closed_note FROM ork_approval_approvers
      WHERE approval_id=$1 AND user_id=$2::uuid`,
    [approvalId, t.userId],
  );
  const ex = existing.rows[0];
  if (ex?.decision) return "unchanged";
  if (ex && !ex.closed_without_decision && ex.approver_slot === t.slot) return "unchanged";
  if (ex?.closed_without_decision) {
    const note = ex.closed_note ?? "";
    if (note.startsWith("Ответил")) {
      if (ex.approver_slot === t.slot) return "unchanged";
      const decidedOnTargetSlot = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=$2 AND decision IS NOT NULL`,
        [approvalId, t.slot],
      );
      if (Number(decidedOnTargetSlot.rows[0]?.n ?? 0) > 0) return "unchanged";
      await db.query(
        `UPDATE ork_approval_approvers SET closed_without_decision=FALSE, closed_note=NULL,
           approver_slot=$3, reason=$4, ork_role=$5
         WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL`,
        [approvalId, t.userId, t.slot, approverReasonForDb(t.reason), prof.rows[0]?.ork_role ?? null],
      );
      return "reopened";
    }
    if (!routeApproverMayReopen(note)) return "unchanged";
    const decidedOnTargetSlot = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=$2 AND decision IS NOT NULL`,
      [approvalId, t.slot],
    );
    if (Number(decidedOnTargetSlot.rows[0]?.n ?? 0) > 0) return "unchanged";
    await db.query(
      `UPDATE ork_approval_approvers SET closed_without_decision=FALSE, closed_note=NULL,
         approver_slot=$3, reason=$4, ork_role=$5
       WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL`,
      [approvalId, t.userId, t.slot, approverReasonForDb(t.reason), prof.rows[0]?.ork_role ?? null],
    );
    return "reopened";
  }
  if (ex && !ex.closed_without_decision) {
    await db.query(
      `UPDATE ork_approval_approvers SET approver_slot=$3, reason=$4, ork_role=$5
       WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL`,
      [approvalId, t.userId, t.slot, approverReasonForDb(t.reason), prof.rows[0]?.ork_role ?? null],
    );
    return "moved";
  }
  const ins = await db.query(
    `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason, approver_slot)
     VALUES ($1, $2::uuid, $3, $4, $5)
     ON CONFLICT (approval_id, user_id) DO UPDATE SET
       approver_slot=EXCLUDED.approver_slot, reason=EXCLUDED.reason, ork_role=EXCLUDED.ork_role,
       closed_without_decision=FALSE, closed_note=NULL
     WHERE ork_approval_approvers.decision IS NULL
     RETURNING xmax`,
    [approvalId, t.userId, prof.rows[0]?.ork_role ?? null, approverReasonForDb(t.reason), t.slot],
  );
  return ins.rowCount ? (ex ? "moved" : "inserted") : "unchanged";
}

async function syncOneOpenApproval(
  db: Db,
  claim: ClaimRow,
  actionCode: string,
  stageCode: string,
  settings: OrkSettings,
  approval: { id: string; stage: string; question: string; claim_id: string },
  syncSlotsTouched?: ReadonlySet<1 | 2>,
): Promise<SyncMessenger | null> {
  const slotTouched = (slot: 1 | 2): boolean => !syncSlotsTouched || syncSlotsTouched.has(slot);

  const amount = claim.amount_estimate !== null ? Number(claim.amount_estimate) : null;
  const repeatHints = await secondApproverReasons(db, claim as never, stageCode, amount, settings);
  const { approvers: resolved, secondHadCandidates: slot2HadCandidates } = await resolveApproversWithMeta(db, {
    claimId: claim.id,
    category: claim.category,
    actionCode,
    stage: stageCode,
    clientGuid: claim.lk_client_guid,
    amount,
    thresholdRub: settings.thresholdRub,
    clientIsTop: claim.client_is_top,
    clientIsKey: claim.client_is_key,
    repeatReasons: repeatHints,
  });

  const targetBySlot = approversTargetsBySlot(resolved);
  const slot2Targets = targetBySlot.get(2) ?? [];

  const answeredRows = await db.query<{ user_id: string }>(
    `SELECT user_id::text FROM ork_approval_approvers WHERE approval_id=$1 AND decision IS NOT NULL`,
    [approval.id],
  );
  const answeredUserIds = new Set(answeredRows.rows.map((r) => r.user_id));

  const effectiveBySlot = new Map<1 | 2, ResolvedApprover[]>();
  for (const slot of [1, 2] as const) {
    effectiveBySlot.set(
      slot,
      (targetBySlot.get(slot) ?? []).filter((t) => !answeredUserIds.has(t.userId)),
    );
  }

  const targetSlotByUser = new Map<string, 1 | 2>();
  for (const slot of [1, 2] as const) {
    for (const t of effectiveBySlot.get(slot) ?? []) {
      const prev = targetSlotByUser.get(t.userId);
      if (prev === undefined || slot < prev) targetSlotByUser.set(t.userId, slot);
    }
  }

  const targetUserIds = new Set(
    [...(targetBySlot.get(1) ?? []), ...(targetBySlot.get(2) ?? [])].map((r) => r.userId),
  );
  for (const uid of targetUserIds) {
    const prof = await db.query<{ effective_b24_user_id: string | null }>(
      `SELECT ${EFFECTIVE_USER_B24_SQL}::text AS effective_b24_user_id FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active WHERE u.id=$1::uuid`,
      [uid],
    );
    if (!prof.rows[0]?.effective_b24_user_id) {
      throw new OrkError(422, "APPROVER_NOT_FOUND", "У согласующего нет ID Б24.");
    }
  }

  const removedUserIds: string[] = [];
  const newUserIds: string[] = [];
  let changed = false;
  let secondMergedIntoFirst = false;
  let promotedFromSecond = false;
  let secondOverlapDropped = false;

  const openBefore = await db.query<{ user_id: string; approver_slot: number }>(
    `SELECT user_id::text, approver_slot FROM ork_approval_approvers
      WHERE approval_id=$1 AND decision IS NULL AND NOT closed_without_decision`,
    [approval.id],
  );
  const slotHasDecisionMap = new Map<1 | 2, boolean>();
  for (const slot of [1, 2] as const) {
    const slotDecided = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=$2 AND decision IS NOT NULL`,
      [approval.id, slot],
    );
    slotHasDecisionMap.set(slot, Number(slotDecided.rows[0]?.n ?? 0) > 0);
  }

  const claimSlot1ForPromote = await loadClaimRouteSlot(db, claim.id, actionCode, 1);
  const explicitFirstSlotUser = (userId: string): boolean =>
    claimSlot1ForPromote?.approver_kind === "user"
    && Boolean(claimSlot1ForPromote.approver_user_id)
    && claimSlot1ForPromote.approver_user_id === userId;

  for (const row of openBefore.rows) {
    const wantSlot = targetSlotByUser.get(row.user_id);
    if (!wantSlot || wantSlot === row.approver_slot) continue;
    if (!slotTouched(row.approver_slot as 1 | 2) && !slotTouched(wantSlot)) continue;
    if (slotHasDecisionMap.get(wantSlot)) {
      const allowPromoteAnsweredFirst =
        row.approver_slot === 2 && wantSlot === 1 && explicitFirstSlotUser(row.user_id);
      if (!allowPromoteAnsweredFirst) continue;
    }
    const t = (effectiveBySlot.get(wantSlot) ?? []).find((x) => x.userId === row.user_id);
    if (!t) continue;
    if (row.approver_slot === 2 && wantSlot === 1) {
      secondMergedIntoFirst = true;
      promotedFromSecond = true;
    }
    const kind = await upsertOpenApproverRow(db, approval.id, t);
    if (kind !== "unchanged") {
      changed = true;
      if (kind === "inserted" || kind === "reopened" || kind === "moved") newUserIds.push(t.userId);
    }
  }

  const slot1TargetIds = new Set((targetBySlot.get(1) ?? []).map((r) => r.userId));
  const slot2RedundantWithFirst =
    slot2HadCandidates
    && slot1TargetIds.size > 0
    && (
      !slot2Targets.length
      || slot2Targets.every((t) => slot1TargetIds.has(t.userId))
    );
  if (slot2RedundantWithFirst) {
    if (!slot2Targets.length) secondMergedIntoFirst = true;
    secondOverlapDropped = true;
  }
  const claimSlot1 = await loadClaimRouteSlot(db, claim.id, actionCode, 1);
  const claimSlot2 = await loadClaimRouteSlot(db, claim.id, actionCode, 2);
  if (
    claimSlot1?.approver_kind === "user"
    && claimSlot2?.approver_kind === "user"
    && claimSlot1.approver_user_id
    && claimSlot1.approver_user_id === claimSlot2.approver_user_id
  ) {
    secondOverlapDropped = true;
  }

  for (const slot of [1, 2] as const) {
    if (!slotTouched(slot)) continue;
    const slotHasDecision = Boolean(slotHasDecisionMap.get(slot));
    if (slotHasDecision) continue;
    const targets = effectiveBySlot.get(slot) ?? [];
    const openRows = await db.query<{ user_id: string }>(
      `SELECT user_id::text FROM ork_approval_approvers
        WHERE approval_id=$1 AND approver_slot=$2 AND decision IS NULL AND NOT closed_without_decision`,
      [approval.id, slot],
    );
    const openSet = new Set(openRows.rows.map((r) => r.user_id));
    const targetIds = new Set(targets.map((t) => t.userId));

    if (targetIds.size === openSet.size && [...targetIds].every((id) => openSet.has(id))) {
      continue;
    }

    if (!targets.length) {
      if (openSet.size) {
        await db.query(
          `UPDATE ork_approval_approvers SET closed_without_decision=TRUE, closed_note='Маршрут изменён'
            WHERE approval_id=$1 AND approver_slot=$2 AND decision IS NULL AND NOT closed_without_decision`,
          [approval.id, slot],
        );
        for (const uid of openSet) removedUserIds.push(uid);
        changed = true;
      }
      continue;
    }

    for (const uid of openSet) {
      if (!targetIds.has(uid)) {
        await db.query(
          `UPDATE ork_approval_approvers SET closed_without_decision=TRUE, closed_note='Переназначено'
            WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL`,
          [approval.id, uid],
        );
        removedUserIds.push(uid);
        changed = true;
      }
    }

    for (const t of targets) {
      const alreadyOpen = await db.query(
        `SELECT 1 FROM ork_approval_approvers
          WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision`,
        [approval.id, t.userId],
      );
      if (alreadyOpen.rowCount) continue;
      const kind = await upsertOpenApproverRow(db, approval.id, t);
      if (kind === "unchanged") continue;
      changed = true;
      if (kind === "inserted" || kind === "reopened" || kind === "moved") newUserIds.push(t.userId);
    }
  }

  const pendingLeft = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
      WHERE approval_id=$1 AND decision IS NULL AND NOT closed_without_decision`,
    [approval.id],
  );
  if (Number(pendingLeft.rows[0]?.n ?? 0) === 0) {
    const awaitingRes = await db.query<{ awaiting_second: boolean }>(
      `SELECT awaiting_second FROM ork_approvals WHERE id=$1`,
      [approval.id],
    );
    const slot2Required = (targetBySlot.get(2) ?? []).length > 0;
    const slot2Decided = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=2 AND decision IS NOT NULL`,
      [approval.id],
    );
    const hasSlot2Decision = Number(slot2Decided.rows[0]?.n ?? 0) > 0;
    const slot1None = await primarySlotExplicitNone(db, claim, actionCode, stageCode, claim.lk_client_guid);
    const awaitingSecond = Boolean(awaitingRes.rows[0]?.awaiting_second);
    const mayFinalizeFromDecisions =
      !awaitingSecond
      || !slot2Required
      || (slot1None && hasSlot2Decision);
    if (mayFinalizeFromDecisions) {
      const finalized = await finalizePendingApprovalFromDecisions(db, approval.id);
      if (finalized) {
        return {
          approvalId: approval.id,
          removedUserIds,
          newUserIds: [],
          reassigned: changed,
          autoClosed: false,
          routeFinalized: true,
          finalizeMeta: finalized,
          secondMergedIntoFirst,
        };
      }
    }
    const autoMeta = await detectAutoApprovalNone(db, {
      claimId: claim.id,
      category: claim.category,
      actionCode,
      stage: stageCode,
      clientGuid: claim.lk_client_guid,
      amount,
      thresholdRub: settings.thresholdRub,
      clientIsTop: claim.client_is_top,
      clientIsKey: claim.client_is_key,
      repeatReasons: repeatHints,
    });
    if (autoMeta) {
      await finalizePendingApprovalAutoOk(db, approval, claim);
      return {
        approvalId: approval.id,
        removedUserIds,
        newUserIds: [],
        reassigned: changed,
        autoClosed: true,
      };
    }
    const escalated = await ensureEscalationApprovers(db, approval.id, 1);
    if (escalated.length) {
      return {
        approvalId: approval.id,
        removedUserIds,
        newUserIds: escalated,
        reassigned: true,
        autoClosed: false,
      };
    }
    throw new OrkValidationError("Некому согласовать: выберите сотрудника.");
  }

  if (!changed && removedUserIds.length === 0 && newUserIds.length === 0) {
    secondMergedIntoFirst = false;
    promotedFromSecond = false;
    secondOverlapDropped = false;
  }

  return {
    approvalId: approval.id,
    removedUserIds,
    newUserIds,
    reassigned:
      changed
      && (removedUserIds.length > 0 || newUserIds.length > 0 || promotedFromSecond || secondOverlapDropped),
    autoClosed: false,
    secondMergedIntoFirst: secondMergedIntoFirst || undefined,
    promotedFromSecond: promotedFromSecond || undefined,
    secondOverlapDropped: secondOverlapDropped || undefined,
  };
}

async function syncOpenApprovalForSlot(
  db: Db,
  claim: ClaimRow,
  actionCode: string,
  stageCode: string,
  settings: OrkSettings,
  syncSlotsTouched?: ReadonlySet<1 | 2>,
): Promise<SyncMessenger | null> {
  const ar = await db.query<{ id: string; stage: string; question: string; claim_id: string }>(
    `SELECT id, stage, question, claim_id::text FROM ork_approvals
      WHERE claim_id=$1::uuid AND action_code=$2 AND status='pending'
      ORDER BY created_at FOR UPDATE`,
    [claim.id, actionCode],
  );
  if (!ar.rows.length) return null;
  const merged: SyncMessenger = {
    approvalId: ar.rows[0]!.id,
    removedUserIds: [],
    newUserIds: [],
    reassigned: false,
    autoClosed: false,
  };
  for (const approval of ar.rows) {
    const one = await syncOneOpenApproval(db, claim, actionCode, stageCode, settings, approval, syncSlotsTouched);
    if (!one) continue;
    merged.approvalId = one.approvalId;
    merged.removedUserIds.push(...one.removedUserIds);
    merged.newUserIds.push(...one.newUserIds);
    merged.reassigned = merged.reassigned || one.reassigned;
    merged.autoClosed = merged.autoClosed || Boolean(one.autoClosed);
    merged.routeFinalized = merged.routeFinalized || Boolean(one.routeFinalized);
    if (one.finalizeMeta) merged.finalizeMeta = one.finalizeMeta;
    merged.secondMergedIntoFirst = merged.secondMergedIntoFirst || Boolean(one.secondMergedIntoFirst);
    merged.promotedFromSecond = merged.promotedFromSecond || Boolean(one.promotedFromSecond);
    merged.secondOverlapDropped = merged.secondOverlapDropped || Boolean(one.secondOverlapDropped);
  }
  return merged.reassigned
    || merged.autoClosed
    || merged.routeFinalized
    || merged.removedUserIds.length > 0
    || merged.promotedFromSecond
    || merged.secondOverlapDropped
    ? merged
    : null;
}

async function assertRouteActionApplicable(
  db: Db,
  claim: ClaimRow,
  claimId: string,
  actionCode: string,
  actionsByStage: Map<string, ActionRow[]>,
  actionMeta: Map<string, ActionRow>,
): Promise<{ stageOrder: string[]; actionMetaRow: ActionRow }> {
  const events = await db.query<{ kind: string; payload: unknown; agent_code: string | null; created_at: Date }>(
    `SELECT kind, payload, agent_code, created_at FROM ork_claim_events WHERE claim_id=$1::uuid ORDER BY created_at ASC`,
    [claimId],
  );
  const historyStages = buildClaimStageHistory(events.rows, [], claim.category).map((h) => h.stage);
  const pre = await preloadRules(db, claim);
  const extraCodes = new Set(pre.claimRoutes.keys());
  extraCodes.add(actionCode);
  const pathStages = mergePathStagesForExtraActions(
    claim,
    historyStages,
    listStagesForPath(claim, historyStages),
    extraCodes,
    actionMeta,
  );
  const stageOrder = pathStages.map((s) => s.stage);
  if (!applicableActionCodes(claim, pathStages, actionsByStage).has(actionCode)) {
    throw new OrkValidationError("Для этой рекламации нельзя настроить выбранный шаг согласования.");
  }
  const row = actionMeta.get(actionCode);
  if (!row) throw new OrkError(404, "NOT_FOUND", "Действие не найдено.");
  return { stageOrder, actionMetaRow: row };
}

async function assertStepNotDone(
  db: Db,
  claim: ClaimRow,
  actionMeta: ActionRow,
  stageOrder: string[],
): Promise<void> {
  const stage = (actionMeta.stage_code ?? "").trim();
  if (!stage) return;
  const events = await db.query<{ kind: string; payload: unknown; agent_code: string | null; created_at: Date }>(
    `SELECT kind, payload, agent_code, created_at FROM ork_claim_events WHERE claim_id=$1::uuid ORDER BY created_at ASC`,
    [claim.id],
  );
  const history = buildClaimStageHistory(events.rows, [], claim.category);
  const historySet = new Set(history.map((h) => h.stage));
  if (stageState(claim, stage, historySet, stageOrder) === "done") {
    throw new OrkError(409, "STEP_DONE", "Этап уже пройден, путь нельзя менять.");
  }
}

async function assertActiveApproverSpec(db: Db, spec: StoredApproverSpec): Promise<void> {
  if (spec.approver_kind === "user" && spec.approver_user_id) {
    const r = await db.query(`SELECT 1 FROM users WHERE id=$1::uuid AND status='active'`, [spec.approver_user_id]);
    if (!r.rowCount) throw new OrkValidationError("Сотрудник не найден или неактивен.");
  }
}

function personLabelForMessage(spec: StoredApproverSpec, users: Map<string, string>): string {
  if (spec.approver_kind === "none") return "без подтверждения";
  if (spec.approver_kind === "user" && spec.approver_user_id) {
    const full = users.get(spec.approver_user_id) ?? "";
    const parts = full.trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return `${parts[0]} ${parts[1]}`;
    return full.trim() || "сотрудник";
  }
  if (spec.approver_kind === "role" && spec.approver_role) {
    return LK_POSITION_OPTIONS.find((p) => p.code === spec.approver_role)?.label ?? spec.approver_role;
  }
  return "—";
}

type RouteWhoLine = { first: string; second: string | null };

async function routeWhoLine(
  db: Db,
  claim: ClaimRow,
  actionCode: string,
  pre: PreloadedRules,
  settings: OrkSettings,
  userMap: Map<string, string>,
): Promise<RouteWhoLine> {
  const s1 = await effectiveSlot1(db, claim, actionCode, pre, claim.lk_client_guid);
  const s2 = await effectiveSlot2(db, claim, actionCode, pre, settings);
  const first = personLabelForMessage(s1.spec, userMap);
  const hasSecond = !(s2.spec.approver_kind === "none" && s2.source === "none");
  if (!hasSecond) return { first, second: null };
  const second =
    s2.spec.approver_kind === "none" ? "без второго" : personLabelForMessage(s2.spec, userMap);
  return { first, second };
}

function formatRouteWhoText(line: RouteWhoLine): string {
  if (line.second) return `первый: ${line.first}, второй: ${line.second}`;
  return line.first;
}

async function applyMessengerAfterSync(
  pool: Pool,
  sync: SyncMessenger | null,
  claim: ClaimRow,
  stageCode: string,
  actionTitle: string,
): Promise<boolean> {
  if (!sync) return false;
  const removed = new Set(sync.removedUserIds);
  if (sync.routeFinalized && sync.finalizeMeta) {
    const marks: Record<string, string> = { ok: "✔ Согласовано", no: "✖ Отказ", edit: "✎ На правку" };
    const footerFinal = `${marks[sync.finalizeMeta.decision]}: ${shortPersonName(sync.finalizeMeta.decidedByName)} · ${toMskShort(sync.finalizeMeta.decidedAt)}`;
    const closedNote = `Ответил ${shortPersonName(sync.finalizeMeta.decidedByName)}`;
    await editApprovalMessengerDeliveries(pool, sync.approvalId, (uid) => (
      removed.has(uid) ? closedNote : footerFinal
    ));
    return true;
  }
  if (!sync.reassigned && !sync.autoClosed) return false;
  await editApprovalMessengerDeliveries(
    pool,
    sync.approvalId,
    (uid) => {
      if (!removed.has(uid)) return null;
      return sync.autoClosed
        ? "Запрос больше не требует вашего ответа."
        : "Запрос переназначен другому согласующему.";
    },
    new Set(),
  );
  if (sync.newUserIds.length) {
    await enqueueApprovalMessengerDeliveries(pool, sync.approvalId, new Set(sync.newUserIds));
    await maybeSendAdminCopy(pool, {
      kind: "approval_created",
      approvalId: sync.approvalId,
      claimId: claim.id,
      testMode: claim.test_mode,
      text: `Переназначение согласования · ${stageCode} ${actionTitle} · №${claim.claim_no}`,
    });
  }
  return true;
}

function routeUserMessage(
  claim: ClaimRow,
  stageCode: string,
  actionTitle: string,
  whoLine: RouteWhoLine,
  reassigned: boolean,
  autoClosed?: boolean,
  sync?: SyncMessenger | null,
): string {
  const who = formatRouteWhoText(whoLine);
  const pathNote = sync?.promotedFromSecond
    ? " Согласующий перенесён со второго места на первое."
    : sync?.secondOverlapDropped
      ? " Второй согласующий совпадает с первым и не запрашивается отдельно."
      : "";
  if (sync?.routeFinalized && sync.finalizeMeta) {
    const marks: Record<string, string> = { ok: "согласовано", no: "отказ", edit: "на правку" };
    const whoDec = shortPersonName(sync.finalizeMeta.decidedByName);
    return `№${claim.claim_no}, ${stageCode} ${actionTitle}: ${who}. Запрос завершён по ответам: ${marks[sync.finalizeMeta.decision]} (${whoDec}).${pathNote}`;
  }
  if (autoClosed) {
    return `№${claim.claim_no}, ${stageCode} ${actionTitle}: ${who}. Открытый запрос подтверждён автоматически.${pathNote}`;
  }
  const head = `№${claim.claim_no}, ${stageCode} ${actionTitle}: ${who}.`;
  if (reassigned) {
    return `${head} Открытый запрос переназначен.${pathNote}`;
  }
  if (pathNote) {
    return `${head}${pathNote}`;
  }
  return `${head} Действует только в этой рекламации.`;
}

export async function putClaimApprovalRouteStep(
  pool: Pool,
  claimId: string,
  actionCode: string,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ message: string; reassigned: boolean }> {
  await assertClaimRouteEditable(pool, claimId, actor);
  const actionMeta = await assertOrkActionExists(pool, actionCode);
  const actionsRes = await pool.query<ActionRow>(
    `SELECT a.code, a.stage_code, a.title, a.requires_approval, COALESCE(r.approver_kind, 'role') AS approver_kind
       FROM ork_approval_actions a LEFT JOIN ork_approval_rules r ON r.action_code = a.code WHERE a.section = 'ork'`,
  );
  const actionsByStage = new Map<string, ActionRow[]>();
  const actionMetaMap = new Map<string, ActionRow>();
  for (const a of actionsRes.rows) {
    actionMetaMap.set(a.code, a);
    if (!a.stage_code) continue;
    const list = actionsByStage.get(a.stage_code) ?? [];
    list.push(a);
    actionsByStage.set(a.stage_code, list);
  }

  const slot1 = body.slot1 as Record<string, unknown> | undefined;
  const slot2 = body.slot2 as Record<string, unknown> | undefined;
  if (!slot1 && !slot2) throw new OrkValidationError("Укажите slot1 и/или slot2.");

  const usersRes = await pool.query<{ id: string; full_name: string }>(
    `SELECT id::text, full_name FROM users WHERE status='active' LIMIT 800`,
  );
  const userMap = new Map(usersRes.rows.map((u) => [u.id, u.full_name]));
  const stageCode = (actionMeta.stage_code ?? "").trim();

  let result: { claim: ClaimRow; syncResult: SyncMessenger | null; whoLine: RouteWhoLine; routeUnchanged?: boolean };
  try {
    result = await withTx(pool, async (db) => {
    const lockedClaim = await loadClaim(db, claimId, true);
    if (!lockedClaim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (lockedClaim.closed_at) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    const { stageOrder } = await assertRouteActionApplicable(
      db,
      lockedClaim,
      claimId,
      actionCode,
      actionsByStage,
      actionMetaMap,
    );
    await assertStepNotDone(db, lockedClaim, actionMeta, stageOrder);
    const settings = await loadOrkSettings(db);
    const pre = await preloadRules(db, lockedClaim);
    let syncResult: SyncMessenger | null = null;
    const touchedSlots = new Set<1 | 2>();
    let routeRowsChanged = false;

    if (slot1) {
      const spec = specFromBody(slot1);
      await assertActiveApproverSpec(db, spec);
      const priorSlot = await loadClaimRouteSlot(db, claimId, actionCode, 1);
      const effectiveSpec = (await effectiveSlot1(db, lockedClaim, actionCode, pre, lockedClaim.lk_client_guid)).spec;
      if (!claimRouteSpecSame(priorSlot, effectiveSpec, spec)) {
        const priorDisplay = priorSlot
          ? displayNameForEvent(priorSlot, userMap, 1)
          : displayForSpec(effectiveSpec, userMap, 1);
        await db.query(
          `INSERT INTO ork_claim_approval_route (claim_id, action_code, slot, approver_kind, approver_user_id, approver_role, updated_at, updated_by)
           VALUES ($1::uuid, $2, 1, $3, $4::uuid, $5, NOW(), $6::uuid)
           ON CONFLICT (claim_id, action_code, slot) DO UPDATE SET
             approver_kind=EXCLUDED.approver_kind, approver_user_id=EXCLUDED.approver_user_id,
             approver_role=EXCLUDED.approver_role, updated_at=NOW(), updated_by=EXCLUDED.updated_by`,
          [claimId, actionCode, spec.approver_kind, spec.approver_user_id, spec.approver_role, actor.userId],
        );
        const label = formatRouteStepLabel(actionCode, stageCode);
        await writeRouteEvent(db, claimId, actor, `${label}: ${priorDisplay} → ${displayNameForEvent(spec, userMap, 1)}`, {
          action_code: actionCode,
          slot: 1,
          before_display: priorDisplay,
          after_display: displayNameForEvent(spec, userMap, 1),
          before: priorSlot,
          after: spec,
        });
        touchedSlots.add(1);
        routeRowsChanged = true;
      }
    }
    if (slot2) {
      const spec = specFromBody(slot2);
      await assertActiveApproverSpec(db, spec);
      const priorSlot = await loadClaimRouteSlot(db, claimId, actionCode, 2);
      const effectiveSpec = (await effectiveSlot2(db, lockedClaim, actionCode, pre, settings)).spec;
      if (!claimRouteSpecSame(priorSlot, effectiveSpec, spec)) {
        const priorDisplay = priorSlot
          ? displayNameForEvent(priorSlot, userMap, 2)
          : displayForSpec(effectiveSpec, userMap, 2);
        await db.query(
          `INSERT INTO ork_claim_approval_route (claim_id, action_code, slot, approver_kind, approver_user_id, approver_role, updated_at, updated_by)
           VALUES ($1::uuid, $2, 2, $3, $4::uuid, $5, NOW(), $6::uuid)
           ON CONFLICT (claim_id, action_code, slot) DO UPDATE SET
             approver_kind=EXCLUDED.approver_kind, approver_user_id=EXCLUDED.approver_user_id,
             approver_role=EXCLUDED.approver_role, updated_at=NOW(), updated_by=EXCLUDED.updated_by`,
          [claimId, actionCode, spec.approver_kind, spec.approver_user_id, spec.approver_role, actor.userId],
        );
        const label = formatRouteStepLabel(actionCode, stageCode);
        await writeRouteEvent(db, claimId, actor, `${label} (второй): ${priorDisplay} → ${displayNameForEvent(spec, userMap, 2)}`, {
          action_code: actionCode,
          slot: 2,
          before_display: priorDisplay,
          after_display: displayNameForEvent(spec, userMap, 2),
          before: priorSlot,
          after: spec,
        });
        touchedSlots.add(2);
        routeRowsChanged = true;
      }
    }

    const preAfter = await preloadRules(db, lockedClaim);
    const whoLine = await routeWhoLine(db, lockedClaim, actionCode, preAfter, settings, userMap);
    if (!routeRowsChanged) {
      const pendingOpen = await db.query(
        `SELECT 1 FROM ork_approvals WHERE claim_id=$1::uuid AND action_code=$2 AND status='pending' LIMIT 1`,
        [claimId, actionCode],
      );
      if ((pendingOpen.rowCount ?? 0) > 0) {
        if (slot1) touchedSlots.add(1);
        if (slot2) touchedSlots.add(2);
        syncResult = await syncOpenApprovalForSlot(db, lockedClaim, actionCode, stageCode, settings, touchedSlots);
        if (syncResult) {
          return { claim: lockedClaim, syncResult, whoLine };
        }
      }
      return { claim: lockedClaim, syncResult: null, whoLine, routeUnchanged: true };
    }
    syncResult = await syncOpenApprovalForSlot(db, lockedClaim, actionCode, stageCode, settings, touchedSlots);
    return { claim: lockedClaim, syncResult, whoLine };
  });
  } catch (error) {
    throwIfPgLockConflict(error);
  }

  if (result.routeUnchanged) {
    const who = formatRouteWhoText(result.whoLine);
    return {
      message: `№${result.claim.claim_no}, ${stageCode} ${actionMeta.title}: ${who}. Правок на этом шаге не было.`,
      reassigned: false,
    };
  }

  if (result.syncResult?.routeFinalized) {
    const outbox = await pool.query<{ id: number }>(
      `SELECT id FROM ork_agent_webhook_outbox WHERE delivery_id=$1 LIMIT 1`,
      [buildDeliveryId(result.syncResult.approvalId, "decided")],
    );
    const outboxId = outbox.rows[0]?.id;
    if (outboxId) await attemptAgentDelivery(pool, outboxId);
  }

  const reassigned = await applyMessengerAfterSync(
    pool,
    result.syncResult,
    result.claim,
    stageCode,
    actionMeta.title,
  );
  if (result.syncResult?.routeFinalized && result.syncResult.finalizeMeta) {
    await writeOrkAudit(pool, {
      channel: "lk",
      action: `approval.decide.${result.syncResult.finalizeMeta.decision}`,
      actorUserId: actor.userId,
      target: result.syncResult.approvalId,
      details: { via: "approval_route_sync", result: "final" },
    });
  }
  const msg = routeUserMessage(
    result.claim,
    stageCode,
    actionMeta.title,
    result.whoLine,
    reassigned || Boolean(result.syncResult?.reassigned),
    result.syncResult?.autoClosed,
    result.syncResult,
  );
  return { message: msg, reassigned: reassigned || Boolean(result.syncResult?.reassigned) };
}

export async function deleteClaimApprovalRouteStep(
  pool: Pool,
  claimId: string,
  actionCode: string,
  actor: OrkActor,
  slot?: 1 | 2,
): Promise<{ message: string }> {
  await assertClaimRouteEditable(pool, claimId, actor);
  const actionMeta = await assertOrkActionExists(pool, actionCode);
  const claim = (await loadClaim(pool, claimId))!;
  const stageCode = (actionMeta.stage_code ?? "").trim();
  const actionsRes = await pool.query<ActionRow>(
    `SELECT a.code, a.stage_code, a.title, a.requires_approval, COALESCE(r.approver_kind, 'role') AS approver_kind
       FROM ork_approval_actions a LEFT JOIN ork_approval_rules r ON r.action_code = a.code WHERE a.section = 'ork'`,
  );
  const actionsByStage = new Map<string, ActionRow[]>();
  const actionMetaMap = new Map<string, ActionRow>();
  for (const a of actionsRes.rows) {
    actionMetaMap.set(a.code, a);
    if (!a.stage_code) continue;
    const list = actionsByStage.get(a.stage_code) ?? [];
    list.push(a);
    actionsByStage.set(a.stage_code, list);
  }

  let result: { claim: ClaimRow; syncResult: SyncMessenger | null; noop?: true };
  try {
    result = await withTx(pool, async (db) => {
    const locked = await loadClaim(db, claimId, true);
    if (!locked) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (locked.closed_at) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    const { stageOrder } = await assertRouteActionApplicable(
      db,
      locked,
      claimId,
      actionCode,
      actionsByStage,
      actionMetaMap,
    );
    await assertStepNotDone(db, locked, actionMeta, stageOrder);
    const settings = await loadOrkSettings(db);
    const del = slot
      ? await db.query(
          `DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid AND action_code=$2 AND slot=$3 RETURNING 1`,
          [claimId, actionCode, slot],
        )
      : await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid AND action_code=$2 RETURNING 1`, [
          claimId,
          actionCode,
        ]);
    if (!del.rowCount) {
      return { claim: locked, syncResult: null, noop: true as const };
    }
    const label = formatRouteStepLabel(actionCode, stageCode);
    await writeRouteEvent(
      db,
      claimId,
      actor,
      slot ? `${label}: слот ${slot} возвращено по правилам` : `${label}: возвращено по правилам`,
      { action_code: actionCode, slot: slot ?? null },
    );
    const touched = slot ? new Set<1 | 2>([slot]) : new Set<1 | 2>([1, 2]);
    const syncResult = await syncOpenApprovalForSlot(db, locked, actionCode, stageCode, settings, touched);
    return { claim: locked, syncResult };
  });
  } catch (error) {
    throwIfPgLockConflict(error);
  }

  if (result.noop) {
    return { message: `№${result.claim.claim_no}: правок на этом шаге не было.` };
  }
  const reassigned = await applyMessengerAfterSync(pool, result.syncResult, result.claim, stageCode, actionMeta.title);
  if (result.syncResult?.routeFinalized && result.syncResult.finalizeMeta) {
    await writeOrkAudit(pool, {
      channel: "lk",
      action: `approval.decide.${result.syncResult.finalizeMeta.decision}`,
      actorUserId: actor.userId,
      target: result.syncResult.approvalId,
      details: { via: "approval_route_sync", result: "final" },
    });
    const marks: Record<string, string> = { ok: "согласовано", no: "отказ", edit: "на правку" };
    const whoDec = shortPersonName(result.syncResult.finalizeMeta.decidedByName);
    return {
      message: `№${result.claim.claim_no}: шаг возвращён по правилам. Запрос завершён по ответам: ${marks[result.syncResult.finalizeMeta.decision]} (${whoDec}).`,
    };
  }
  const autoNote = result.syncResult?.autoClosed ? " Открытый запрос подтверждён автоматически." : "";
  const reNote = reassigned && !result.syncResult?.autoClosed && !result.syncResult?.routeFinalized
    ? " Открытый запрос переназначен."
    : "";
  return { message: `№${result.claim.claim_no}: шаг возвращён по правилам.${reNote}${autoNote}` };
}

export async function deleteClaimApprovalRouteAll(pool: Pool, claimId: string, actor: OrkActor): Promise<{ message: string }> {
  const claim = await assertClaimRouteEditable(pool, claimId, actor);

  const syncResults: Array<{ sync: SyncMessenger | null; stageCode: string; title: string }> = [];
  try {
  await withTx(pool, async (db) => {
    const locked = await loadClaim(db, claimId, true);
    if (!locked) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const affected = await db.query<{ action_code: string }>(
      `SELECT DISTINCT action_code FROM ork_claim_approval_route WHERE claim_id=$1::uuid`,
      [claimId],
    );
    const settings = await loadOrkSettings(db);
    await db.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await writeRouteEvent(db, claimId, actor, "Сброшен весь путь согласования", {});
    for (const row of affected.rows) {
      const meta = await assertOrkActionExists(db, row.action_code);
      const stageCode = (meta.stage_code ?? "").trim();
      const sync = await syncOpenApprovalForSlot(db, locked, row.action_code, stageCode, settings, new Set([1, 2]));
      syncResults.push({ sync, stageCode, title: meta.title });
    }
  });
  } catch (error) {
    throwIfPgLockConflict(error);
  }

  let touchedOpen = false;
  for (const item of syncResults) {
    const hit = await applyMessengerAfterSync(pool, item.sync, claim, item.stageCode, item.title);
    if (
      hit
      || item.sync?.reassigned
      || item.sync?.autoClosed
      || item.sync?.routeFinalized
      || (item.sync?.removedUserIds.length ?? 0) > 0
    ) {
      touchedOpen = true;
    }
  }

  const openNote = touchedOpen ? " Закрыты и переназначены открытые запросы согласования." : "";
  return { message: `№${claim.claim_no}: путь согласования возвращён по общим правилам.${openNote}` };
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
  await assertOrkActionExists(pool, actionCode);
  await withTx(pool, async (db) => {
    const prior = await db.query(`SELECT * FROM ork_approval_category_rules WHERE action_code=$1 AND category=$2`, [
      actionCode,
      category,
    ]);
    const spec = specFromBody(body);
    await assertActiveApproverSpec(db, spec);
    const broken = await evaluateStoredRuleBroken(db, spec, null);
    await db.query(
      `INSERT INTO ork_approval_category_rules (action_code, category, approver_kind, approver_user_id, approver_role, broken, updated_at, updated_by)
       VALUES ($1, $2, $3, $4::uuid, $5, $6, NOW(), $7::uuid)
       ON CONFLICT (action_code, category) DO UPDATE SET
         approver_kind=EXCLUDED.approver_kind, approver_user_id=EXCLUDED.approver_user_id,
         approver_role=EXCLUDED.approver_role, broken=EXCLUDED.broken, updated_at=NOW(), updated_by=EXCLUDED.updated_by`,
      [actionCode, category, spec.approver_kind, spec.approver_user_id, spec.approver_role, broken, actorUserId],
    );
    await db.query(
      `INSERT INTO ork_approval_rule_audit (actor_user_id, target, category, before, after)
       VALUES ($1::uuid, $2, $3, $4::jsonb, $5::jsonb)`,
      [actorUserId, actionCode, category, JSON.stringify(prior.rows[0] ?? {}), JSON.stringify(spec)],
    );
  });
}

export async function deleteCategoryApprovalRule(
  pool: Pool,
  actorUserId: string,
  actionCode: string,
  category: OrkApprovalCategory,
): Promise<void> {
  await assertOrkActionExists(pool, actionCode);
  await withTx(pool, async (db) => {
    const prior = await db.query(`SELECT * FROM ork_approval_category_rules WHERE action_code=$1 AND category=$2`, [
      actionCode,
      category,
    ]);
    await db.query(`DELETE FROM ork_approval_category_rules WHERE action_code=$1 AND category=$2`, [actionCode, category]);
    if (prior.rowCount) {
      await db.query(
        `INSERT INTO ork_approval_rule_audit (actor_user_id, target, category, before, after)
         VALUES ($1::uuid, $2, $3, $4::jsonb, '{}'::jsonb)`,
        [actorUserId, actionCode, category, JSON.stringify(prior.rows[0])],
      );
    }
  });
}

export async function deleteCategoryRulesForAction(pool: Pool, actorUserId: string, actionCode: string): Promise<void> {
  await assertOrkActionExists(pool, actionCode);
  await withTx(pool, async (db) => {
    const prior = await db.query(`SELECT * FROM ork_approval_category_rules WHERE action_code=$1`, [actionCode]);
    await db.query(`DELETE FROM ork_approval_category_rules WHERE action_code=$1`, [actionCode]);
    for (const row of prior.rows) {
      await db.query(
        `INSERT INTO ork_approval_rule_audit (actor_user_id, target, category, before, after)
         VALUES ($1::uuid, $2, $3, $4::jsonb, '{}'::jsonb)`,
        [actorUserId, actionCode, row.category, JSON.stringify(row)],
      );
    }
  });
}