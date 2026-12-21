import { getOrkBranchFCodes, getOrkBranchMCodes, getOrkMainPCodes, isOrkStageHidden } from "./stage-registry";
import { formatOrkStageAgentLine, orkStageScaleShortTitle, resolveOrkAgentTitle, resolveStageAgentCode } from "./stage-catalog";

export type ClaimStageHistoryEntry = {
  stage: string;
  reached_at: string;
  agent_code: string | null;
  agent_title: string | null;
};

export type ClaimStageScaleBranch = {
  variant: "none" | "M" | "F";
  sub_codes: string[];
  current_sub: string | null;
};

export type ClaimStageScaleStep = {
  code: string;
  title: string;
  state: "done" | "current" | "pending";
  dot: "filled" | "outline" | "empty";
  reached_at: string | null;
  agent_title: string | null;
  /** Полное название этапа с агентом (подсказка на шкале). */
  tooltip: string | null;
  kind: "main" | "branch";
  branch?: ClaimStageScaleBranch;
};

type AgentCatalogRow = { code: string; title: string };

export type ClaimEventRow = {
  kind: string;
  payload: unknown;
  agent_code: string | null;
  created_at: Date;
};

const P4_OR_LATER_STAGES = new Set(["P4", "P5", "P6", "P7"]);

export function isClaimStageP4OrLater(stage: string | null | undefined): boolean {
  if (!stage) return false;
  return P4_OR_LATER_STAGES.has(stage.trim());
}

function stageFromClaimEventPayload(ev: ClaimEventRow): string {
  const payload = ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
    ? (ev.payload as Record<string, unknown>)
    : {};
  const stage = typeof payload.stage === "string" ? payload.stage.trim() : "";
  return stage;
}

/** First transition to P4–P7 in claim_upsert / claim_stage_human events (ascending by time). */
export function firstP4ReachedAtFromEvents(events: readonly ClaimEventRow[]): Date | null {
  const sorted = events
    .filter((e) => e.kind === "claim_upsert" || e.kind === "claim_stage_human")
    .slice()
    .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
  for (const ev of sorted) {
    const stage = stageFromClaimEventPayload(ev);
    if (stage && isClaimStageP4OrLater(stage)) return ev.created_at;
  }
  return null;
}

export function fallbackP4ReachedAt(input: {
  stage: string | null;
  closed_at: Date | null;
  updated_at: Date | null;
}): Date | null {
  if (!isClaimStageP4OrLater(input.stage)) return null;
  return input.closed_at ?? input.updated_at ?? null;
}

const FALLBACK_M_CODES = ["M1", "M2", "M3", "M4", "M5"] as const;
const FALLBACK_F_CODES = ["F1", "F2", "F3", "F4", "F5"] as const;
const FALLBACK_P_ORDER = ["P1", "P2", "P3", "P4", "P5", "P6", "P7"] as const;

function mCodes(): readonly string[] {
  try {
    const c = getOrkBranchMCodes();
    return c.length ? c : FALLBACK_M_CODES;
  } catch {
    return FALLBACK_M_CODES;
  }
}

function fCodes(): readonly string[] {
  try {
    const c = getOrkBranchFCodes();
    return c.length ? c : FALLBACK_F_CODES;
  } catch {
    return FALLBACK_F_CODES;
  }
}

function mainPOrder(): string[] {
  try {
    const fromRegistry = getOrkMainPCodes();
    return fromRegistry.length ? [...fromRegistry] : [...FALLBACK_P_ORDER];
  } catch {
    return [...FALLBACK_P_ORDER];
  }
}

function buildMainOrder(): string[] {
  const pList = mainPOrder();
  const idx = pList.indexOf("P3");
  const branchAt = idx >= 0 ? idx + 1 : Math.min(3, pList.length);
  return [...pList.slice(0, branchAt), "BRANCH", ...pList.slice(branchAt)];
}

function stageVisibleOnScale(code: string, currentStage: string | null, historyStages: string[]): boolean {
  try {
    if (!isOrkStageHidden(code)) return true;
  } catch {
    return true;
  }
  if (currentStage === code) return true;
  return historyStages.includes(code);
}

function visibleSubCodes(codes: readonly string[], currentStage: string | null, historyStages: string[]): string[] {
  return codes.filter((c) => stageVisibleOnScale(c, currentStage, historyStages));
}

function stageTitle(code: string): string {
  if (code === "BRANCH") return "";
  return orkStageScaleShortTitle(code);
}

function stageTooltip(code: string, category: string | null, agentCode: string | null, catalog: readonly AgentCatalogRow[]): string {
  return formatOrkStageAgentLine({ stage: code, category, agent_code: agentCode, catalog }).stage_name;
}

export function detectBranchVariant(input: {
  claimType: string | null;
  currentStage: string | null;
  historyStages: string[];
}): "M" | "F" | "none" {
  const all = new Set<string>();
  if (input.currentStage) all.add(input.currentStage);
  for (const s of input.historyStages) all.add(s);
  if ([...all].some((s) => s.startsWith("M"))) return "M";
  if ([...all].some((s) => s.startsWith("F"))) return "F";
  if (input.claimType === "mechanical") return "M";
  return "none";
}

function agentTitleForStage(
  stage: string,
  eventAgentCode: string | null,
  category: string | null,
  catalog: readonly AgentCatalogRow[],
): string | null {
  const code = resolveStageAgentCode({ stage, category, agent_code: eventAgentCode });
  return code ? resolveOrkAgentTitle(code, catalog) : null;
}

function linearIndex(stage: string | null, mainOrder: readonly string[]): number {
  if (!stage) return -1;
  if (stage.startsWith("P")) return mainOrder.indexOf(stage);
  if (stage.startsWith("M") || stage.startsWith("F")) return mainOrder.indexOf("BRANCH");
  return -1;
}

function latestBranchHistory(
  history: readonly ClaimStageHistoryEntry[],
  prefix: "M" | "F",
): ClaimStageHistoryEntry | null {
  const codeSet = new Set<string>(prefix === "M" ? mCodes() : fCodes());
  let picked: ClaimStageHistoryEntry | null = null;
  for (const h of history) {
    if (codeSet.has(h.stage)) picked = h;
  }
  return picked;
}

/** First time each stage appears in claim_upsert events (ascending). */
export function buildClaimStageHistory(
  events: readonly ClaimEventRow[],
  catalog: readonly AgentCatalogRow[],
  category: string | null = null,
): ClaimStageHistoryEntry[] {
  const upserts = events
    .filter((e) => e.kind === "claim_upsert")
    .slice()
    .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
  const seen = new Set<string>();
  const out: ClaimStageHistoryEntry[] = [];
  for (const ev of upserts) {
    const payload = ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
      ? (ev.payload as Record<string, unknown>)
      : {};
    const stage = typeof payload.stage === "string" ? payload.stage.trim() : "";
    if (!stage || seen.has(stage)) continue;
    seen.add(stage);
    const code = ev.agent_code?.trim() || null;
    out.push({
      stage,
      reached_at: ev.created_at.toISOString(),
      agent_code: code,
      agent_title: agentTitleForStage(stage, code, category, catalog),
    });
  }
  return out;
}

export function buildClaimStageScale(input: {
  currentStage: string | null;
  claimType: string | null;
  category?: string | null;
  history: readonly ClaimStageHistoryEntry[];
  catalog?: readonly AgentCatalogRow[];
}): ClaimStageScaleStep[] {
  const category = input.category ?? null;
  const catalog = input.catalog ?? [];
  const historyStages = input.history.map((h) => h.stage);
  const branchVariant = detectBranchVariant({
    claimType: input.claimType,
    currentStage: input.currentStage,
    historyStages,
  });
  const historyByStage = new Map(input.history.map((h) => [h.stage, h]));
  const mainOrder = buildMainOrder();
  const currentIdx = linearIndex(input.currentStage, mainOrder);
  const branchIdx = mainOrder.indexOf("BRANCH");
  const onBranchStage =
    Boolean(input.currentStage?.startsWith("M")) || Boolean(input.currentStage?.startsWith("F"));
  const mBranch = visibleSubCodes(mCodes(), input.currentStage, historyStages);
  const fBranch = visibleSubCodes(fCodes(), input.currentStage, historyStages);

  const steps: ClaimStageScaleStep[] = [];

  for (const code of mainOrder) {
    if (code !== "BRANCH" && !stageVisibleOnScale(code, input.currentStage, historyStages)) {
      continue;
    }
    if (code === "BRANCH") {
      const onBranch = input.currentStage?.startsWith("M") || input.currentStage?.startsWith("F");
      let state: ClaimStageScaleStep["state"] = "pending";
      if (currentIdx >= 0) {
        if (currentIdx > branchIdx) state = "done";
        else if (currentIdx === branchIdx) state = "current";
      } else if (historyByStage.has("P4") || historyStages.some((s) => s.startsWith("P4"))) {
        state = "done";
      }

      const branch: ClaimStageScaleBranch =
        branchVariant === "M"
          ? { variant: "M", sub_codes: mBranch, current_sub: onBranch && input.currentStage?.startsWith("M") ? input.currentStage : null }
          : branchVariant === "F"
            ? { variant: "F", sub_codes: fBranch, current_sub: onBranch && input.currentStage?.startsWith("F") ? input.currentStage : null }
            : { variant: "none", sub_codes: [], current_sub: null };

      const displayCode =
        branchVariant === "M"
          ? (mBranch.length ? `${mBranch[0]}–${mBranch[mBranch.length - 1]}` : "M")
          : branchVariant === "F"
            ? (fBranch.length ? `${fBranch[0]}–${fBranch[fBranch.length - 1]}` : "F")
            : "M / F";
      const displayTitle =
        branchVariant === "none"
          ? "Ветка не нужна"
          : onBranch && input.currentStage
            ? stageTitle(input.currentStage)
            : branchVariant === "M"
              ? "Ветка механики"
              : "Ветка фабрики";

      const branchHist =
        branchVariant === "M"
          ? latestBranchHistory(input.history, "M")
          : branchVariant === "F"
            ? latestBranchHistory(input.history, "F")
            : null;

      let dot: ClaimStageScaleStep["dot"] = "empty";
      if (state === "done") {
        dot = branchVariant === "none" ? "empty" : "filled";
      } else if (state === "current") {
        dot = branchVariant === "none" ? "empty" : "outline";
      }

      const branchStageForTip = input.currentStage?.startsWith("M") || input.currentStage?.startsWith("F")
        ? input.currentStage
        : branchHist?.stage ?? null;
      steps.push({
        code: displayCode,
        title: displayTitle,
        state,
        dot,
        kind: "branch",
        branch,
        reached_at: branchHist?.reached_at ?? null,
        agent_title: branchHist?.agent_title ?? null,
        tooltip: branchStageForTip
          ? stageTooltip(branchStageForTip, category, branchHist?.agent_code ?? null, catalog)
          : null,
      });
      continue;
    }

    let state: ClaimStageScaleStep["state"] = "pending";
    const stepIdx = mainOrder.indexOf(code);
    if (onBranchStage && code.startsWith("P") && stepIdx > branchIdx) {
      state = "pending";
    } else if (currentIdx >= 0) {
      if (stepIdx < currentIdx) state = "done";
      else if (stepIdx === currentIdx) state = "current";
    } else if (historyByStage.has(code)) {
      state = "done";
    }

    const hist = historyByStage.get(code);
    const dot: ClaimStageScaleStep["dot"] =
      state === "done" ? "filled" : state === "current" ? "outline" : "empty";

    steps.push({
      code,
      title: stageTitle(code),
      state,
      dot,
      kind: "main",
      reached_at: hist?.reached_at ?? null,
      agent_title: hist?.agent_title ?? null,
      tooltip: stageTooltip(code, category, hist?.agent_code ?? null, catalog),
    });
  }

  return steps;
}

export type ClaimWaitingOn = {
  kind: "approval" | "agent" | "agent_question" | "expert" | "client" | "none";
  label: string | null;
  due_at: string | null;
  note?: string | null;
};

export function buildClaimWaitingOn(input: {
  closedAt: Date | null;
  agentTitle: string | null;
  slaDueAt: string | null;
  agentQuestion?: { addressee_name: string; escalate_at: string | null } | null;
  waitingClient?: { since_at: string; note: string } | null;
  approvals: Array<{
    status: string;
    due_at: Date | string | null;
    approvers: Array<{ name: string; decision: string | null }>;
  }>;
}): ClaimWaitingOn {
  if (input.closedAt) return { kind: "none", label: null, due_at: null };
  if (input.agentQuestion?.addressee_name) {
    return {
      kind: "agent_question",
      label: input.agentQuestion.addressee_name,
      due_at: input.agentQuestion.escalate_at ?? input.slaDueAt,
    };
  }
  const pending = input.approvals.filter((a) => a.status === "pending");
  if (pending.length) {
    const names: string[] = [];
    let due: string | null = null;
    for (const a of pending) {
      if (!due && a.due_at) due = a.due_at instanceof Date ? a.due_at.toISOString() : String(a.due_at);
      for (const appr of a.approvers ?? []) {
        if (!appr.decision && appr.name?.trim()) names.push(appr.name.trim());
      }
    }
    if (names.length) {
      return { kind: "approval", label: names.join(", "), due_at: due ?? input.slaDueAt };
    }
  }
  if (input.waitingClient?.since_at) {
    return {
      kind: "client",
      label: "клиент",
      due_at: input.waitingClient.since_at,
      note: input.waitingClient.note,
    };
  }
  if (input.agentTitle?.trim()) {
    return { kind: "agent", label: input.agentTitle.trim(), due_at: input.slaDueAt };
  }
  return { kind: "none", label: null, due_at: input.slaDueAt };
}