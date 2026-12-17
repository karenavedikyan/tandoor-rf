import type { Pool } from "pg";
import { formatAgentLinkLine, loadAgentLinkStatus, type AgentLinkStatus } from "./agent-link-status";
import { countOpenOrkClaims } from "./executor";
import { ORK_AGENT_STATE_LABELS, ORK_CATEGORIES, orkAgentDisplayTitle } from "./format";
import { formatOrkStageAgentLine, orkStageScaleShortTitle } from "./stage-catalog";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { loadOrkSettings } from "./service";
import { computeClaimSla, slaNormsFromSettings } from "./sla";

export type OrkAgentClaimRef = {
  claim_id: string;
  claim_no: string;
  stage: string | null;
  stage_label: string | null;
};

export type OrkAgentCardState = "works" | "idle" | "waiting_you" | "waiting_reply" | "failure";

export type OrkAgentListItem = {
  code: string;
  title: string;
  responsibility: string;
  active: boolean;
  sort_order: number;
  stages: string[];
  stage_labels: string[];
  categories: string[];
  claims: OrkAgentClaimRef[];
  claims_count: number;
  overdue_count: number;
  state: OrkAgentCardState;
  state_label: string;
  link_line: string;
};

export type OrkManualLeadRef = {
  claim_id: string;
  claim_no: string;
};

export type OrkAgentsListResponse = {
  executor: "agents" | "cowork";
  openClaimsCount: number;
  items: OrkAgentListItem[];
  link: AgentLinkStatus;
  cowork_claims?: OrkAgentClaimRef[];
  manual_lead_self?: OrkManualLeadRef[];
};

function waitingExternal(label: string | null | undefined): boolean {
  const t = (label ?? "").trim();
  return t.length > 0 && /^жд[её]м/i.test(t);
}

export async function loadOrkAgentsList(pool: Pool, actorUserId: string): Promise<OrkAgentsListResponse> {
  const settings = await loadOrkSettings(pool);
  const openClaimsCount = await countOpenOrkClaims(pool);
  const link = await loadAgentLinkStatus(pool);
  if (settings.executor === "cowork") {
    const openClaims = await pool.query<{ claim_id: string; claim_no: string; stage: string | null; category: string | null }>(
      `SELECT id::text AS claim_id, claim_no, stage, category
         FROM ork_claims WHERE closed_at IS NULL AND archived_at IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC`,
    );
    const coworkCatalog = await loadOrkAgentTitleCatalog(pool);
  const coworkClaims: OrkAgentClaimRef[] = openClaims.rows.map((c) => ({
      claim_id: c.claim_id,
      claim_no: c.claim_no,
      stage: c.stage,
      stage_label: c.stage
        ? formatOrkStageAgentLine({ stage: c.stage, category: c.category, catalog: coworkCatalog }).stage_title
        : null,
    }));
    return {
      executor: settings.executor,
      openClaimsCount,
      items: [],
      link,
      cowork_claims: coworkClaims,
    };
  }

  const agentCatalog = await loadOrkAgentTitleCatalog(pool);
  const r = await pool.query(
    `SELECT code, title, responsibility, active, sort_order, last_seen_at, stages, categories
       FROM ork_agents WHERE section = 'ork' ORDER BY sort_order, code`,
  );
  const claims = await pool.query<{
    code: string;
    claim_id: string;
    claim_no: string;
    stage: string | null;
    category: string | null;
    agent_status_label: string;
    closed_at: Date | null;
    sla: unknown;
  }>(
    `SELECT current_agent_code AS code, id::text AS claim_id, claim_no, stage, category,
            agent_status_label, closed_at, sla
       FROM ork_claims
      WHERE closed_at IS NULL AND archived_at IS NULL AND deleted_at IS NULL AND current_agent_code IS NOT NULL`,
  );

  const claimIds = claims.rows.map((row) => row.claim_id);
  const waitingMeClaims = new Set<string>();
  if (claimIds.length) {
    const apr = await pool.query<{ claim_id: string }>(
      `SELECT DISTINCT a.claim_id::text
         FROM ork_approvals a
         JOIN ork_approval_approvers aa ON aa.approval_id = a.id
        WHERE a.claim_id = ANY($1::uuid[]) AND a.status = 'pending'
          AND aa.decision IS NULL AND NOT aa.closed_without_decision
          AND (aa.user_id = $2::uuid OR EXISTS (
            SELECT 1 FROM user_work_settings ws
             WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $2::uuid
          ))`,
      [claimIds, actorUserId],
    );
    for (const row of apr.rows) waitingMeClaims.add(row.claim_id);
  }

  const failedAgents = new Set<string>();
  if (claimIds.length) {
    const failed = await pool.query<{ code: string }>(
      `SELECT DISTINCT c.current_agent_code AS code
         FROM ork_agent_webhook_outbox o
         JOIN ork_claims c ON c.b24_task_id::text = o.payload->>'claim_b24_task_id'
        WHERE o.status IN ('failed', 'pending') AND o.attempts > 0
          AND c.closed_at IS NULL AND c.current_agent_code IS NOT NULL`,
    );
    for (const row of failed.rows) {
      if (row.code) failedAgents.add(row.code);
    }
  }

  const slaNorms = slaNormsFromSettings(settings);
  const byAgent = new Map<string, Array<{
    claim_id: string;
    claim_no: string;
    stage: string | null;
    agent_status_label: string;
    overdue: boolean;
    waiting_me: boolean;
  }>>();

  for (const row of claims.rows) {
    if (!byAgent.has(row.code)) byAgent.set(row.code, []);
    const sla = computeClaimSla({
      stage: row.stage,
      sla: row.sla,
      closedAt: row.closed_at,
      norms: slaNorms,
    });
    byAgent.get(row.code)!.push({
      claim_id: row.claim_id,
      claim_no: row.claim_no,
      stage: row.stage,
      agent_status_label: row.agent_status_label,
      overdue: sla.sla === "overdue",
      waiting_me: waitingMeClaims.has(row.claim_id),
    });
  }

  const items: OrkAgentListItem[] = r.rows.map((agent) => {
    const agentClaims = byAgent.get(agent.code) ?? [];
    const claimsOut: OrkAgentClaimRef[] = agentClaims.map((c) => {
      const row = claims.rows.find((x) => x.claim_id === c.claim_id);
      const stage_label = row?.stage
        ? formatOrkStageAgentLine({
          stage: row.stage,
          category: row.category,
          catalog: agentCatalog,
        }).stage_title
        : null;
      return {
        claim_id: c.claim_id,
        claim_no: c.claim_no,
        stage: c.stage,
        stage_label,
      };
    });
    const overdueCount = agentClaims.filter((c) => c.overdue).length;
    let state: OrkAgentCardState;
    if (!agentClaims.length) state = "idle";
    else if (failedAgents.has(agent.code)) state = "failure";
    else if (agentClaims.some((c) => c.waiting_me)) state = "waiting_you";
    else if (agentClaims.length > 0 && agentClaims.every((c) => waitingExternal(c.agent_status_label))) state = "waiting_reply";
    else state = "works";

    return {
      code: agent.code,
      title: orkAgentDisplayTitle(agent.code, agent.title, agentCatalog),
      stage_labels: ((agent.stages as string[]) ?? []).map((code) => orkStageScaleShortTitle(code)),
      responsibility: agent.responsibility,
      active: agent.active,
      sort_order: agent.sort_order,
      stages: (agent.stages as string[]) ?? [],
      categories: (agent.categories as string[]) ?? [],
      claims: claimsOut,
      claims_count: agentClaims.length,
      overdue_count: overdueCount,
      state,
      state_label: ORK_AGENT_STATE_LABELS[state] ?? "Работает",
      link_line: formatAgentLinkLine(link, agent.last_seen_at as Date | null),
    };
  }).filter((a) => a.active || a.claims.length);

  const manualSelf = await pool.query<{ claim_id: string; claim_no: string }>(
    `SELECT id::text AS claim_id, claim_no FROM ork_claims
      WHERE manual_by = $1::uuid AND closed_at IS NULL AND archived_at IS NULL AND deleted_at IS NULL
      ORDER BY updated_at DESC LIMIT 20`,
    [actorUserId],
  );

  return {
    executor: settings.executor,
    openClaimsCount,
    items,
    link,
    manual_lead_self: manualSelf.rows,
  };
}

export function formatAgentCategories(codes: string[]): string {
  if (!codes.length) return "Все категории";
  return codes.map((c) => ORK_CATEGORIES[c] ?? c).join(", ");
}