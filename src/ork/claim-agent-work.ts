import { draftKindLabel, ORK_ROLE_LABELS, orkAgentDisplayTitle } from "./format";
import { resolveStageAgentCode } from "./stage-catalog";

export type AgentCatalogRow = { code: string; title: string; responsibility?: string };

export type AgentBlockStored = {
  agent: string;
  title?: string;
  text?: string;
  updated_at?: string | null;
  task?: string;
  status?: string;
  kind?: string;
};

export type AgentWorkRowStatus = "working" | "done" | "waiting" | "stalled" | "stopped";

export type AgentWorkNeed = {
  who: string;
  role: string;
  what: string;
  mine: boolean;
};

export type AgentWorkRow = {
  agent_code: string;
  title: string;
  status: AgentWorkRowStatus;
  at: string | null;
  task: string | null;
  kind: "result" | "proposal" | null;
  text: string | null;
  text_label: "result" | "proposal" | "question";
  needs: AgentWorkNeed[];
};

export type AgentWorkSummary = {
  total: number;
  done: number;
  working: number;
  waiting: number;
  stalled: number;
  stopped: number;
};

export type OpenExpertRequestSnap = {
  expert_user_id: string;
  expert_name: string;
  closed_at?: Date | string | null;
};

export type PendingApprovalSnap = {
  status: string;
  stage_name?: string | null;
  stage_title?: string | null;
  stage?: string | null;
  approvers: Array<{ userId?: string; name: string; role?: string | null; decision: string | null }>;
};

export type PendingDraftSnap = {
  kind: string;
  linked_approval_id?: string | null;
};

export type OpenQuestionSnap = {
  text: string;
  to_name: string;
  to_role: string;
  addressee_user_id: string;
  agent_code: string | null;
  created_at: string | null;
};

export type BuildClaimAgentWorkInput = {
  agentBlocks: AgentBlockStored[];
  catalog: readonly AgentCatalogRow[];
  currentAgentCode: string | null;
  stage: string | null;
  category: string | null;
  lifecycleMode: "active" | "archived" | "deleted";
  closedAt: Date | string | null;
  manualBy: string | null;
  failureAgentLead: boolean;
  openExpertRequest: OpenExpertRequestSnap | null;
  pendingApprovals: PendingApprovalSnap[];
  pendingDraftAction: PendingDraftSnap | null;
  canEditClaimActions: boolean;
  viewerUserId: string;
  viewerName: string;
  openQuestion: OpenQuestionSnap | null;
};

function blockTimestamp(b: AgentBlockStored): number {
  const raw = b.updated_at;
  if (!raw) return 0;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? t : 0;
}

function resolveAgentTitle(block: AgentBlockStored, catalog: readonly AgentCatalogRow[]): string {
  const fromBlock = (block.title ?? "").trim();
  if (fromBlock) return fromBlock;
  const fromCat = orkAgentDisplayTitle(block.agent, catalog.find((c) => c.code === block.agent)?.title ?? "", catalog);
  if (fromCat.trim()) return fromCat.trim();
  return "Агент";
}

function resolveTask(block: AgentBlockStored, catalog: readonly AgentCatalogRow[]): string | null {
  const fromBlock = (block.task ?? "").trim();
  if (fromBlock) return fromBlock;
  const resp = catalog.find((c) => c.code === block.agent)?.responsibility?.trim();
  return resp || null;
}

function resolveCurrentAgentCode(input: BuildClaimAgentWorkInput): string | null {
  const explicit = (input.currentAgentCode ?? "").trim();
  if (explicit) return explicit;
  return resolveStageAgentCode({
    stage: input.stage,
    category: input.category,
    agent_code: null,
  });
}

function approvalActionLabel(a: PendingApprovalSnap): string {
  return (a.stage_name ?? a.stage_title ?? a.stage ?? "согласование").trim();
}

function roleLabel(role: string | null | undefined): string {
  const r = (role ?? "").trim();
  if (!r) return "";
  return ORK_ROLE_LABELS[r as keyof typeof ORK_ROLE_LABELS] ?? r;
}

function resolveQuestionTargetAgentCode(input: BuildClaimAgentWorkInput): string | null {
  if (!input.openQuestion) return null;
  const qCode = (input.openQuestion.agent_code ?? "").trim();
  if (qCode) return qCode;
  return resolveCurrentAgentCode(input);
}

function buildNeedsForAgentRow(input: BuildClaimAgentWorkInput, agentCode: string): AgentWorkNeed[] {
  const needs: AgentWorkNeed[] = [];
  const currentCode = resolveCurrentAgentCode(input);
  const isCurrent = Boolean(currentCode && agentCode === currentCode);
  if (isCurrent) {
    const ex = input.openExpertRequest;
    if (ex && !ex.closed_at) {
      const mine = ex.expert_user_id === input.viewerUserId;
      needs.push({
        who: ex.expert_name || "эксперт",
        role: "эксперт",
        what: "ответить на запрос ОРК",
        mine,
      });
    }
    for (const appr of input.pendingApprovals) {
      if (appr.status !== "pending") continue;
      const action = approvalActionLabel(appr);
      for (const p of appr.approvers ?? []) {
        if (p.decision) continue;
        needs.push({
          who: (p.name || "").trim() || "—",
          role: roleLabel(p.role),
          what: "согласовать: " + action,
          mine: Boolean(p.userId && p.userId === input.viewerUserId),
        });
      }
    }
    const draft = input.pendingDraftAction;
    if (draft && input.canEditClaimActions && !draft.linked_approval_id) {
      const label = draftKindLabel(draft.kind);
      needs.push({
        who: input.viewerName || "вы",
        role: "",
        what: "согласовать черновик «" + label + "»",
        mine: true,
      });
    }
  }
  const qTarget = resolveQuestionTargetAgentCode(input);
  const q = input.openQuestion;
  if (q && qTarget === agentCode) {
    needs.push({
      who: q.to_name,
      role: q.to_role,
      what: "ответить на вопрос агента",
      mine: q.addressee_user_id === input.viewerUserId,
    });
  }
  return needs;
}

function rowKind(block: AgentBlockStored): "result" | "proposal" | null {
  const k = (block.kind ?? "").trim();
  if (k === "proposal") return "proposal";
  if (k === "result") return "result";
  if (!k) return "result";
  return null;
}

function agentBlockStatus(block: AgentBlockStored): "working" | "done" | undefined {
  const s = (block.status ?? "").trim();
  if (s === "working" || s === "done") return s;
  return undefined;
}

function resolveRowStatus(
  input: BuildClaimAgentWorkInput,
  agentCode: string,
  isCurrent: boolean,
  needs: AgentWorkNeed[],
): AgentWorkRowStatus {
  if (input.lifecycleMode === "archived" || input.lifecycleMode === "deleted") return "stopped";
  if (input.closedAt) return "done";
  if (input.manualBy) {
    return isCurrent ? "stopped" : "done";
  }
  if (isCurrent) {
    if (needs.length > 0) return "waiting";
    if (input.failureAgentLead && input.lifecycleMode === "active") return "stalled";
    return "working";
  }
  const stored = input.agentBlocks.find((b) => b.agent === agentCode);
  const st = stored ? agentBlockStatus(stored) : undefined;
  if (st === "working") {
    return input.failureAgentLead && input.lifecycleMode === "active" ? "stalled" : "working";
  }
  return "done";
}

export function buildClaimAgentWork(input: BuildClaimAgentWorkInput): { summary: AgentWorkSummary; rows: AgentWorkRow[] } {
  const catalog = input.catalog ?? [];
  const currentCode = resolveCurrentAgentCode(input);
  const candidates = (input.agentBlocks ?? []).filter((b) => {
    const text = (b.text ?? "").trim();
    const task = (b.task ?? "").trim();
    return Boolean(text || task);
  });

  const questionTarget = resolveQuestionTargetAgentCode(input);
  const currentInBlocks = currentCode ? candidates.some((b) => b.agent === currentCode) : false;

  const rows: AgentWorkRow[] = candidates.map((block) => {
    const isCurrent = Boolean(currentCode && block.agent === currentCode && currentInBlocks);
    const isQuestionRow = Boolean(questionTarget && block.agent === questionTarget && input.openQuestion);
    const activeRow = isCurrent || isQuestionRow;
    const needs = activeRow ? buildNeedsForAgentRow(input, block.agent) : [];
    let status = resolveRowStatus(input, block.agent, isCurrent || isQuestionRow, needs);
    const textRaw = (block.text ?? "").trim();
    let textLabel: AgentWorkRow["text_label"] = rowKind(block) === "proposal" ? "proposal" : "result";
    let text: string | null = textRaw || null;
    if (isQuestionRow && input.openQuestion) {
      status = "waiting";
      text = (input.openQuestion.text ?? "").trim() || text;
      textLabel = "question";
    }
    const kind = textLabel === "question" ? null : rowKind(block);
    return {
      agent_code: block.agent,
      title: resolveAgentTitle(block, catalog),
      status,
      at: block.updated_at ?? null,
      task: resolveTask(block, catalog),
      kind,
      text,
      text_label: textLabel,
      needs: status === "waiting" ? needs : [],
    };
  });

  const questionTargetCode = resolveQuestionTargetAgentCode(input);
  if (input.openQuestion && questionTargetCode && !rows.some((r) => r.agent_code === questionTargetCode)) {
    const needs = buildNeedsForAgentRow(input, questionTargetCode);
    const catRow = catalog.find((c) => c.code === questionTargetCode);
    const title = orkAgentDisplayTitle(questionTargetCode, catRow?.title ?? "", catalog).trim() || "Агент";
    const qAt = input.openQuestion.created_at ?? null;
    rows.push({
      agent_code: questionTargetCode,
      title,
      status: "waiting",
      at: qAt,
      task: null,
      kind: null,
      text: (input.openQuestion.text ?? "").trim() || null,
      text_label: "question",
      needs,
    });
  }

  rows.sort((a, b) => {
    const aCur = currentCode && a.agent_code === currentCode ? 1 : 0;
    const bCur = currentCode && b.agent_code === currentCode ? 1 : 0;
    if (aCur !== bCur) return bCur - aCur;
    return blockTimestamp(
      input.agentBlocks.find((x) => x.agent === b.agent_code) ?? { agent: b.agent_code },
    ) - blockTimestamp(
      input.agentBlocks.find((x) => x.agent === a.agent_code) ?? { agent: a.agent_code },
    );
  });

  const summary: AgentWorkSummary = {
    total: rows.length,
    done: 0,
    working: 0,
    waiting: 0,
    stalled: 0,
    stopped: 0,
  };
  for (const r of rows) {
    summary[r.status] += 1;
  }

  return { summary, rows };
}