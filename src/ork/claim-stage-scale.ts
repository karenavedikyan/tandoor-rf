import { ORK_STAGES } from "./format";

export type ClaimStageHistoryEntry = {
  stage: string;
  reached_at: string;
  agent_code: string | null;
  agent_title: string | null;
};

export type ClaimStageScaleStep = {
  code: string | null;
  name: string;
  state: "done" | "current" | "pending";
  reached_at: string | null;
  agent_title: string | null;
};

type AgentCatalogRow = { code: string; title: string };

type ClaimEventRow = {
  kind: string;
  payload: unknown;
  agent_code: string | null;
  created_at: Date;
};

function stageName(code: string | null, fallback?: string): string {
  if (!code) return fallback ?? "";
  return ORK_STAGES[code] ?? code;
}

function branchCodes(kind: "M" | "F" | "none"): string[] {
  if (kind === "M") return ["M1", "M2", "M3", "M4", "M5"];
  if (kind === "F") return ["F1", "F2", "F3", "F4", "F5"];
  return [];
}

function detectBranchKind(input: {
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
  const row = catalog.find((a) => a.code === code);
  return row?.title?.trim() || null;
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

function indexInOrder(stage: string | null, order: string[]): number {
  if (!stage) return -1;
  return order.indexOf(stage);
}

export function buildClaimStageScale(input: {
  currentStage: string | null;
  claimType: string | null;
  history: readonly ClaimStageHistoryEntry[];
}): ClaimStageScaleStep[] {
  const historyStages = input.history.map((h) => h.stage);
  const branchKind = detectBranchKind({
    claimType: input.claimType,
    currentStage: input.currentStage,
    historyStages,
  });
  const historyByStage = new Map(input.history.map((h) => [h.stage, h]));

  const linear: Array<{ code: string | null; name: string }> = [
    { code: "P1", name: stageName("P1") },
    { code: "P2", name: stageName("P2") },
    { code: "P3", name: stageName("P3") },
  ];
  if (branchKind === "none") {
    linear.push({ code: null, name: "Ветка не нужна" });
  } else {
    for (const code of branchCodes(branchKind)) {
      linear.push({ code, name: stageName(code) });
    }
  }
  for (const code of ["P4", "P5", "P6", "P7"]) {
    linear.push({ code, name: stageName(code) });
  }

  const orderCodes = linear.map((x) => x.code).filter((c): c is string => Boolean(c));
  const currentIdx = indexInOrder(input.currentStage, orderCodes);
  let pseudoIdx = currentIdx;
  if (pseudoIdx < 0 && input.currentStage?.startsWith("M") && branchKind === "M") {
    pseudoIdx = indexInOrder(input.currentStage, orderCodes);
  }
  if (pseudoIdx < 0 && input.currentStage?.startsWith("F") && branchKind === "F") {
    pseudoIdx = indexInOrder(input.currentStage, orderCodes);
  }

  const p4LinearIdx = linear.findIndex((s) => s.code === "P4");
  return linear.map((step, i) => {
    if (!step.code) {
      const branchDone =
        pseudoIdx >= p4LinearIdx ||
        (pseudoIdx < 0 && p4LinearIdx > 0 && historyByStage.has("P4"));
      return {
        code: null,
        name: step.name,
        state: branchDone ? "done" : pseudoIdx >= 0 && pseudoIdx >= i ? "current" : "pending",
        reached_at: null,
        agent_title: null,
      };
    }
    const stepOrderIdx = orderCodes.indexOf(step.code);
    let state: ClaimStageScaleStep["state"] = "pending";
    if (pseudoIdx >= 0) {
      if (stepOrderIdx < pseudoIdx) state = "done";
      else if (step.code === input.currentStage) state = "current";
    } else if (historyByStage.has(step.code)) {
      state = "done";
    }
    const hist = historyByStage.get(step.code);
    return {
      code: step.code,
      name: step.name,
      state,
      reached_at: hist?.reached_at ?? null,
      agent_title: hist?.agent_title ?? null,
    };
  });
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

export function claimExpertEngaged(input: {
  currentStage: string | null;
  claimType: string | null;
  agentBlocks: unknown;
  history: readonly ClaimStageHistoryEntry[];
}): boolean {
  if (Array.isArray(input.agentBlocks)) {
    for (const block of input.agentBlocks) {
      if (block && typeof block === "object" && (block as { agent?: string }).agent === "expert") return true;
    }
  }
  const stages = new Set<string>();
  if (input.currentStage) stages.add(input.currentStage);
  for (const h of input.history) stages.add(h.stage);
  return stages.has("P3");
}