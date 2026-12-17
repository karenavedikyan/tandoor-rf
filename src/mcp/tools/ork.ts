import type { Pool } from "pg";
import { loadOrkConfig } from "../../ork/config";
import { loadOrkActor } from "../../ork/access";
import { buildClaimVisibilitySql } from "../../ork/client-zone";
import { formatOrkStageAgentLine } from "../../ork/stage-catalog";
import { loadOrkAgentTitleCatalog } from "../../ork/agents-catalog";
import { loadOrkSettings } from "../../ork/service";
import { computeClaimSla, slaNormsFromSettings } from "../../ork/sla";
import type { McpSession } from "../session";
import { truncateForMcp } from "../truncate";
import { CLAIM_STAFF_ACTIVE_SQL } from "../../ork/claim-lifecycle";

function parseLimit(raw: unknown, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

async function requireOrkActor(pool: Pool, session: McpSession) {
  if (!loadOrkConfig().enabled) {
    return { error: { code: "NOT_FOUND", message: "Раздел ОРК отключён." } };
  }
  const actor = await loadOrkActor(pool, session.accessContext.userId);
  if (!actor?.hasOrkAccess) {
    return { error: { code: "FORBIDDEN", message: "Раздел «Рекламации» недоступен." } };
  }
  return { actor };
}

export async function mcpOrkClaims(pool: Pool, session: McpSession, args: Record<string, unknown>) {
  const gate = await requireOrkActor(pool, session);
  if ("error" in gate) return gate;
  const { actor } = gate;
  if (actor.orkRole === "client_manager" && actor.scope === "none") {
    return { error: { code: "FORBIDDEN", message: "Список рекламаций недоступен для вашей роли." } };
  }
  const limit = parseLimit(args.limit, 50, 25);
  const status = typeof args.status === "string" ? args.status.trim() : "all";
  const scope = await buildClaimVisibilitySql(pool, actor, 1);
  const params = [...scope.params];
  const filters = [`(${scope.sql})`, CLAIM_STAFF_ACTIVE_SQL];
  if (status === "waiting_me") {
    params.push(actor.userId);
    const userP = params.length;
    filters.push(`EXISTS (
      SELECT 1 FROM ork_approvals a JOIN ork_approval_approvers aa ON aa.approval_id = a.id
      WHERE a.claim_id = c.id AND a.status = 'pending' AND aa.decision IS NULL AND aa.closed_without_decision = FALSE
        AND (aa.user_id = $${userP}::uuid OR EXISTS (
          SELECT 1 FROM user_work_settings ws
          WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $${userP}::uuid
        ))
    )`);
  } else if (status === "overdue") {
    filters.push(`c.closed_at IS NULL AND (
      CASE
        WHEN c.stage LIKE 'F%' THEN NULLIF(c.sla->>'factory_due', '')::timestamptz
        WHEN c.stage LIKE 'M%' THEN NULLIF(c.sla->>'materials_due', '')::timestamptz
        WHEN c.stage IN ('P4', 'P5', 'P6', 'P7') THEN NULLIF(c.sla->>'decision_due', '')::timestamptz
        ELSE NULLIF(c.sla->>'client_reply_due', '')::timestamptz
      END < NOW()
    )`);
  }
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const slaSettings = await loadOrkSettings(pool);
  const slaNorms = slaNormsFromSettings(slaSettings);
  const r = await pool.query(
    `SELECT c.id::text, c.claim_no, c.client_name, c.manager_name, c.stage, c.category,
            c.created_at, c.updated_at, c.closed_at, c.sla
       FROM ork_claims c
      WHERE ${filters.join(" AND ")}
      ORDER BY c.updated_at DESC
      LIMIT $${params.length + 1}`,
    [...params, limit],
  );
  const items = r.rows.map((row) => {
    const slaComputed = computeClaimSla({
      stage: row.stage as string | null,
      sla: row.sla,
      closedAt: row.closed_at as Date | null,
      norms: slaNorms,
    });
    const labels = formatOrkStageAgentLine({
      stage: row.stage as string | null,
      category: row.category as string | null,
      catalog,
    });
    return {
      id: row.id,
      claim_no: row.claim_no,
      client_name: row.client_name,
      manager_name: row.manager_name,
      stage: row.stage,
      stage_title: labels.stage_title,
      agent_title: labels.agent_title,
      stage_name: labels.stage_name,
      category: row.category,
      overdue: Boolean(slaComputed.sla === "overdue" && !row.closed_at),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  });
  return truncateForMcp({ items });
}

export async function mcpOrkApprovals(pool: Pool, session: McpSession, args: Record<string, unknown>) {
  const gate = await requireOrkActor(pool, session);
  if ("error" in gate) return gate;
  const { actor } = gate;
  const limit = parseLimit(args.limit, 50, 25);
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const r = await pool.query(
    `SELECT a.id, a.stage, a.agent_code, a.question, a.amount::float8 AS amount, a.due_at, a.created_at,
            c.id::text AS claim_id, c.claim_no, c.client_name, c.category
       FROM ork_approval_approvers aa
       JOIN ork_approvals a ON a.id = aa.approval_id
       JOIN ork_claims c ON c.id = a.claim_id
      WHERE aa.decision IS NULL AND a.status = 'pending'
        AND c.archived_at IS NULL AND c.deleted_at IS NULL
        AND (aa.user_id = $1::uuid OR EXISTS (
          SELECT 1 FROM user_work_settings ws
          WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $1::uuid
        ))
      ORDER BY a.due_at NULLS LAST, a.created_at
      LIMIT $2`,
    [actor.userId, limit],
  );
  const items = r.rows.map((row) => {
    const labels = formatOrkStageAgentLine({
      stage: row.stage as string,
      category: row.category as string | null,
      agent_code: row.agent_code as string | null,
      catalog,
    });
    return {
      ...row,
      stage_title: labels.stage_title,
      agent_title: labels.agent_title,
      stage_name: labels.stage_name,
    };
  });
  return truncateForMcp({ items });
}