export type ClaimSlaKind = "client_reply" | "materials" | "decision" | "factory";

export type SlaNorms = {
  clientReplyHours: number;
  materialsDays: number;
  decisionDays: number;
  factoryDays: number;
};

export type SlaState = "ok" | "warn" | "overdue";

export type ComputedClaimSla = {
  sla: SlaState;
  sla_due_at: string | null;
  sla_kind: ClaimSlaKind | null;
};

export function slaNormsFromSettings(settings: {
  slaClientReplyHours: number;
  slaMaterialsDays: number;
  slaDecisionDays: number;
  slaFactoryDays: number;
}): SlaNorms {
  return {
    clientReplyHours: settings.slaClientReplyHours,
    materialsDays: settings.slaMaterialsDays,
    decisionDays: settings.slaDecisionDays,
    factoryDays: settings.slaFactoryDays,
  };
}

export const DEFAULT_SLA_NORMS: SlaNorms = {
  clientReplyHours: 2,
  materialsDays: 2,
  decisionDays: 1,
  factoryDays: 2,
};

function parseSlaJson(raw: unknown): Record<string, string | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.trim() && v.trim() !== "...") out[k] = v;
    else out[k] = null;
  }
  return out;
}

export function slaKindForStage(stage: string | null): ClaimSlaKind {
  if (!stage) return "client_reply";
  if (stage.startsWith("F")) return "factory";
  if (stage.startsWith("M")) return "materials";
  if (stage === "P4" || stage === "P5" || stage === "P6" || stage === "P7") return "decision";
  return "client_reply";
}

function dueKeyForKind(kind: ClaimSlaKind): string {
  if (kind === "factory") return "factory_due";
  if (kind === "materials") return "materials_due";
  if (kind === "decision") return "decision_due";
  return "client_reply_due";
}

export function normWindowMs(kind: ClaimSlaKind, norms: SlaNorms): number {
  switch (kind) {
    case "client_reply":
      return norms.clientReplyHours * 60 * 60 * 1000;
    case "materials":
      return norms.materialsDays * 24 * 60 * 60 * 1000;
    case "decision":
      return norms.decisionDays * 24 * 60 * 60 * 1000;
    case "factory":
      return norms.factoryDays * 24 * 60 * 60 * 1000;
    default:
      return norms.decisionDays * 24 * 60 * 60 * 1000;
  }
}

export function computeClaimSla(
  input: {
    stage: string | null;
    sla: unknown;
    closedAt: Date | null;
    now?: Date;
    norms?: SlaNorms;
  },
): ComputedClaimSla {
  const now = input.now ?? new Date();
  if (input.closedAt) {
    return { sla: "ok", sla_due_at: null, sla_kind: null };
  }
  const kind = slaKindForStage(input.stage);
  const slaObj = parseSlaJson(input.sla);
  const dueRaw = slaObj[dueKeyForKind(kind)] ?? null;
  if (!dueRaw) {
    return { sla: "ok", sla_due_at: null, sla_kind: kind };
  }
  const dueAt = new Date(dueRaw);
  if (Number.isNaN(dueAt.getTime())) {
    return { sla: "ok", sla_due_at: null, sla_kind: kind };
  }
  const dueIso = dueAt.toISOString();
  if (dueAt.getTime() <= now.getTime()) {
    return { sla: "overdue", sla_due_at: dueIso, sla_kind: kind };
  }
  const windowMs = normWindowMs(kind, input.norms ?? DEFAULT_SLA_NORMS);
  const remaining = dueAt.getTime() - now.getTime();
  if (windowMs > 0 && remaining / windowMs < 0.25) {
    return { sla: "warn", sla_due_at: dueIso, sla_kind: kind };
  }
  return { sla: "ok", sla_due_at: dueIso, sla_kind: kind };
}