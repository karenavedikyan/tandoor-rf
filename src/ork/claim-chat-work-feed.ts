import { buildClaimStageHistory, type ClaimEventRow } from "./claim-stage-scale";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { orkStageTitle, resolveOrkAgentTitle } from "./stage-catalog";
import type { Pool } from "pg";
import { maskClaimEventsForActor } from "./claim-event-mask";

const SYSTEM_FEED_KINDS = new Set([
  "approval_created",
  "approval_decision",
  "approval_cancelled",
  "approval_requested_human",
  "expert_requested",
  "expert_answered",
  "claim_stage_human",
]);

const WORK_FEED_KIND = "agent_log";

export type ClaimChatFeedItem = {
  id: string;
  type: "work" | "system";
  agent_title: string | null;
  actor: string | null;
  text: string;
  created_at: string;
};

export type ClaimChatStageItem = {
  stage: string;
  title: string;
  agent_title: string | null;
  reached_at: string;
};

type EventRow = {
  id: string;
  kind: string;
  text: string;
  actor_label: string | null;
  agent_code: string | null;
  payload?: unknown;
  created_at: Date;
};

function isFeedKind(kind: string): boolean {
  return kind === WORK_FEED_KIND || SYSTEM_FEED_KINDS.has(kind);
}

function actorForFeedRow(
  row: EventRow,
  catalog: Awaited<ReturnType<typeof loadOrkAgentTitleCatalog>>,
): string | null {
  const label = (row.actor_label ?? "").trim();
  if (label && label !== "ИИ-агент ОРК") return label;
  const fromAgent = row.agent_code ? resolveOrkAgentTitle(row.agent_code, catalog) : null;
  if (fromAgent) return fromAgent;
  return label || null;
}

function toFeedItem(
  row: EventRow,
  catalog: Awaited<ReturnType<typeof loadOrkAgentTitleCatalog>>,
): ClaimChatFeedItem | null {
  const text = String(row.text ?? "").trim();
  if (row.kind !== "approval_created" && !text) return null;
  const created =
    row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
  if (row.kind === WORK_FEED_KIND) {
    const agentTitle =
      resolveOrkAgentTitle(row.agent_code, catalog) ?? "Агент ОРК";
    return {
      id: row.id,
      type: "work",
      agent_title: agentTitle,
      actor: null,
      text,
      created_at: created,
    };
  }
  if (!SYSTEM_FEED_KINDS.has(row.kind)) return null;
  return {
    id: row.id,
    type: "system",
    agent_title: null,
    actor: actorForFeedRow(row, catalog),
    text,
    created_at: created,
  };
}

export function buildClaimChatStagesFromHistory(
  history: ReturnType<typeof buildClaimStageHistory>,
): ClaimChatStageItem[] {
  return history.map((h, index) => ({
    stage: h.stage,
    title:
      index === 0
        ? `Принята из Битрикс24 · ${orkStageTitle(h.stage)}`
        : orkStageTitle(h.stage),
    agent_title: h.agent_title,
    reached_at: h.reached_at,
  }));
}

export function buildClaimChatFeedFromEventRows(
  feedRows: readonly EventRow[],
  stageRows: readonly ClaimEventRow[],
  category: string | null,
  catalog: Awaited<ReturnType<typeof loadOrkAgentTitleCatalog>>,
  hideContacts: boolean,
): { feed: ClaimChatFeedItem[]; stages: ClaimChatStageItem[] } {
  const history = buildClaimStageHistory(stageRows, catalog, category);
  const stages = buildClaimChatStagesFromHistory(history);

  const maskedFeed = hideContacts
    ? maskClaimEventsForActor([...feedRows], true)
    : feedRows;
  const feedAsc: ClaimChatFeedItem[] = [];
  for (const row of maskedFeed) {
    if (!isFeedKind(row.kind)) continue;
    const item = toFeedItem(row, catalog);
    if (item) feedAsc.push(item);
  }
  return { feed: feedAsc, stages };
}

export async function loadClaimChatWorkFeed(
  pool: Pool,
  claimId: string,
  category: string | null,
  hideContacts: boolean,
): Promise<{ feed: ClaimChatFeedItem[]; stages: ClaimChatStageItem[] }> {
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const stageEvents = await pool.query<EventRow>(
    `SELECT id::text, kind, text, actor_label, agent_code, payload, created_at
       FROM ork_claim_events
      WHERE claim_id = $1::uuid AND kind = 'claim_upsert'
      ORDER BY created_at ASC, id ASC`,
    [claimId],
  );
  const feedPick = await pool.query<EventRow>(
    `SELECT id::text, kind, text, actor_label, agent_code, created_at
       FROM (
         SELECT id, kind, text, actor_label, agent_code, created_at
           FROM ork_claim_events
          WHERE claim_id = $1::uuid
            AND (
              kind = 'agent_log'
              OR kind = ANY($2::text[])
            )
          ORDER BY created_at DESC, id DESC
          LIMIT 500
       ) sub
      ORDER BY created_at ASC, id ASC`,
    [claimId, [...SYSTEM_FEED_KINDS]],
  );
  return buildClaimChatFeedFromEventRows(
    feedPick.rows,
    stageEvents.rows as ClaimEventRow[],
    category,
    catalog,
    hideContacts,
  );
}