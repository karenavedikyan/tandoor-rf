import { feedAtIso } from "./format";

export type CommonFeedItemKind = "message" | "stage_divider" | "journal" | "agent_question";

export type CommonFeedItem = {
  kind: CommonFeedItemKind;
  sort_id: number;
  at: string;
  important: boolean;
  message?: Record<string, unknown>;
  divider?: { stage: string; stage_title: string; agent_title: string | null };
  journal?: { event_kind: string; title: string; text: string; event_id: string };
  agent_question?: Record<string, unknown>;
};

const JOURNAL_KINDS = new Set([
  "agent_log",
  "comment",
  "approval_created",
  "approval_decision",
  "approval_cancelled",
  "claim_assigned",
  "claim_stage_human",
  "approval_requested_human",
  "agent_question_created",
  "agent_question_answered",
  "expert_requested",
  "expert_answered",
  "draft_handed_off",
  "draft_handoff_returned",
]);

function journalImportant(kind: string): boolean {
  return kind !== "agent_log";
}

function stageFromPayload(payload: unknown): { stage?: string; agent?: string; from?: string } {
  if (!payload || typeof payload !== "object") return {};
  const p = payload as Record<string, unknown>;
  const stage =
    typeof p.stage === "string"
      ? p.stage
      : typeof p.to_stage === "string"
        ? p.to_stage
        : undefined;
  const from =
    typeof p.from_stage === "string"
      ? p.from_stage
      : typeof p.previous_stage === "string"
        ? p.previous_stage
        : undefined;
  const agent = typeof p.agent_code === "string" ? p.agent_code : typeof p.agent === "string" ? p.agent : undefined;
  return { stage, agent, from };
}

function eventText(e: { text?: string; payload: unknown }): string {
  if (typeof e.text === "string" && e.text.trim()) return e.text.trim();
  const p = e.payload && typeof e.payload === "object" ? (e.payload as Record<string, unknown>) : {};
  if (typeof p.text === "string" && p.text.trim()) return p.text.trim();
  if (typeof p.body === "string" && p.body.trim()) return p.body.trim();
  return "";
}

export function buildCommonFeed(input: {
  messages: Array<Record<string, unknown>>;
  events: Array<{
    id: string;
    kind: string;
    created_at: string;
    payload: unknown;
    agent_code: string | null;
    title?: string;
    text?: string;
  }>;
  agentBlocks: Array<{ agent?: string; text?: string; updated_at?: string; title?: string }>;
  stageTitle: (stage: string | null | undefined) => string;
  agentTitle: (code: string | null | undefined) => string;
  openQuestion: Record<string, unknown> | null;
  includeMeta?: boolean;
}): { items: CommonFeedItem[]; counts: { all: number; important: number } } {
  const includeMeta = input.includeMeta !== false;
  const items: CommonFeedItem[] = [];
  let sortSeq = 0;
  const push = (item: Omit<CommonFeedItem, "sort_id">) => {
    items.push({ ...item, sort_id: sortSeq++ });
  };

  for (const m of input.messages) {
    if (m.message_kind === "system") continue;
    push({
      kind: "message",
      at: feedAtIso(m.created_at),
      important:
        m.author_kind === "human" || m.author_kind === "agent" || m.message_kind === "user",
      message: m,
    });
  }

  if (includeMeta) {
    let lastDividerStage: string | null = null;
    for (const e of input.events) {
      if (e.kind === "claim_upsert" || e.kind === "claim_stage_human") {
        const { stage, agent, from } = stageFromPayload(e.payload);
        const next = stage ?? "";
        if (e.kind === "claim_upsert" && (!next || next === (from ?? lastDividerStage))) continue;
        if (next === lastDividerStage && e.kind === "claim_upsert") continue;
        lastDividerStage = next || lastDividerStage;
        push({
          kind: "stage_divider",
          at: feedAtIso(e.created_at),
          important: true,
          divider: {
            stage: next,
            stage_title: input.stageTitle(next),
            agent_title: agent ? input.agentTitle(agent) : e.agent_code ? input.agentTitle(e.agent_code) : null,
          },
        });
        continue;
      }
      if (!JOURNAL_KINDS.has(e.kind)) continue;
      if (e.kind === "agent_question_created" && input.openQuestion && input.openQuestion.status === "open") continue;
      const text = eventText(e);
      if (!text && e.kind !== "agent_question_answered") continue;
      push({
        kind: "journal",
        at: feedAtIso(e.created_at),
        important: journalImportant(e.kind),
        journal: {
          event_kind: e.kind,
          title: e.title ?? e.kind,
          text,
          event_id: e.id,
        },
      });
    }

    for (const b of input.agentBlocks) {
      if (!b.text?.trim()) continue;
      push({
        kind: "journal",
        at: b.updated_at ?? "",
        important: false,
        journal: {
          event_kind: "agent_block",
          title: b.title?.trim() || input.agentTitle(b.agent ?? null),
          text: String(b.text).trim(),
          event_id: `block:${b.agent ?? "?"}`,
        },
      });
    }

    if (input.openQuestion) {
      push({
        kind: "agent_question",
        at: feedAtIso(input.openQuestion.created_at),
        important: true,
        agent_question: input.openQuestion,
      });
    }
  }

  items.sort((a, b) => {
    const ta = new Date(a.at).getTime();
    const tb = new Date(b.at).getTime();
    if (ta !== tb) return ta - tb;
    return a.sort_id - b.sort_id;
  });

  collapseAdjacentStageDividers(items);

  const all = items.length;
  const important = items.filter((i) => i.important || i.kind === "agent_question" || i.kind === "stage_divider").length;
  return { items, counts: { all, important } };
}

export function collapseAdjacentStageDividers(items: CommonFeedItem[]): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    if (items[i]?.kind === "stage_divider" && items[i - 1]?.kind === "stage_divider") {
      items.splice(i, 1);
    }
  }
}

export function filterCommonFeedView(items: CommonFeedItem[], view: "all" | "important"): CommonFeedItem[] {
  if (view === "all") return items;
  return items.filter((i) => i.important || i.kind === "agent_question" || i.kind === "stage_divider");
}

export function humanMessageStatus(input: {
  author_user_id: string | null;
  viewer_user_id: string;
  receipts: Array<{ delivered_at: string | null; read_at: string | null }>;
}): "queued" | "delivered" | "read" | null {
  if (!input.author_user_id || input.author_user_id !== input.viewer_user_id) return null;
  if (!input.receipts.length) return "queued";
  const anyRead = input.receipts.some((r) => r.read_at);
  if (anyRead) return "read";
  const anyDel = input.receipts.some((r) => r.delivered_at);
  return anyDel ? "delivered" : "queued";
}

export function humanMessageStatusFromAllRecipients(
  receipts: Array<{ delivered_at: string | null; read_at: string | null }>,
): "queued" | "delivered" | "read" {
  if (!receipts.length) return "queued";
  if (receipts.some((r) => r.read_at)) return "read";
  if (receipts.some((r) => r.delivered_at)) return "delivered";
  return "queued";
}