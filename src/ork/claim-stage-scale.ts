import { ORK_STAGES } from "./format";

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

const M_CODES = ["M1", "M2", "M3", "M4", "M5"] as const;
const F_CODES = ["F1", "F2", "F3", "F4", "F5"] as const;
const MAIN_ORDER = ["P1", "P2", "P3", "BRANCH", "P4", "P5", "P6", "P7"] as const;

/** Shorter labels on the card stage scale (branch sub-stages). */
const STAGE_SCALE_SHORT: Readonly<Record<string, string>> = {
  M2: "Склад / логистика",
  M3: "Чья вина",
  M4: "Списание",
  F2: "Ответ фабрики",
  F3: "Поставка",
  F4: "Рекламация фабрике",
};

function stageTitle(code: string): string {
  if (code === "BRANCH") return "";
  return STAGE_SCALE_SHORT[code] ?? ORK_STAGES[code] ?? code;
}

function detectBranchVariant(input: {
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

function agentTitleForCode(code: string | null, catalog: readonly AgentCatalogRow[]): string | null {
  if (!code) return null;
  return catalog.find((a) => a.code === code)?.title?.trim() || null;
}

function linearIndex(stage: string | null): number {
  if (!stage) return -1;
  if (stage.startsWith("P")) return MAIN_ORDER.indexOf(stage as (typeof MAIN_ORDER)[number]);
  if (stage.startsWith("M") || stage.startsWith("F")) return MAIN_ORDER.indexOf("BRANCH");
  return -1;
}

function latestBranchHistory(
  history: readonly ClaimStageHistoryEntry[],
  prefix: "M" | "F",
): ClaimStageHistoryEntry | null {
  const codeSet = new Set<string>(prefix === "M" ? M_CODES : F_CODES);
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
      agent_title: agentTitleForCode(code, catalog),
    });
  }
  return out;
}

export function buildClaimStageScale(input: {
  currentStage: string | null;
  claimType: string | null;
  history: readonly ClaimStageHistoryEntry[];
}): ClaimStageScaleStep[] {
  const historyStages = input.history.map((h) => h.stage);
  const branchVariant = detectBranchVariant({
    claimType: input.claimType,
    currentStage: input.currentStage,
    historyStages,
  });
  const historyByStage = new Map(input.history.map((h) => [h.stage, h]));
  const currentIdx = linearIndex(input.currentStage);
  const branchIdx = MAIN_ORDER.indexOf("BRANCH");
  const onBranchStage =
    Boolean(input.currentStage?.startsWith("M")) || Boolean(input.currentStage?.startsWith("F"));

  const steps: ClaimStageScaleStep[] = [];

  for (const code of MAIN_ORDER) {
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
          ? { variant: "M", sub_codes: [...M_CODES], current_sub: onBranch && input.currentStage?.startsWith("M") ? input.currentStage : null }
          : branchVariant === "F"
            ? { variant: "F", sub_codes: [...F_CODES], current_sub: onBranch && input.currentStage?.startsWith("F") ? input.currentStage : null }
            : { variant: "none", sub_codes: [], current_sub: null };

      const displayCode =
        branchVariant === "M" ? "M1–M5" : branchVariant === "F" ? "F1–F5" : "M / F";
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

      steps.push({
        code: displayCode,
        title: displayTitle,
        state,
        dot,
        kind: "branch",
        branch,
        reached_at: branchHist?.reached_at ?? null,
        agent_title: branchHist?.agent_title ?? null,
      });
      continue;
    }

    let state: ClaimStageScaleStep["state"] = "pending";
    const stepIdx = MAIN_ORDER.indexOf(code);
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
    });
  }

  return steps;
}

export type ClaimWaitingOn = {
  kind: "approval" | "agent" | "expert" | "none";
  label: string | null;
  due_at: string | null;
};

export function buildClaimWaitingOn(input: {
  closedAt: Date | null;
  agentTitle: string | null;
  slaDueAt: string | null;
  approvals: Array<{
    status: string;
    due_at: Date | string | null;
    approvers: Array<{ name: string; decision: string | null }>;
  }>;
}): ClaimWaitingOn {
  if (input.closedAt) return { kind: "none", label: null, due_at: null };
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
  if (input.agentTitle?.trim()) {
    return { kind: "agent", label: input.agentTitle.trim(), due_at: input.slaDueAt };
  }
  return { kind: "none", label: null, due_at: input.slaDueAt };
}