import type { Pool } from "pg";
import type { OrkActor } from "./access";
import { canSeeClientContacts } from "./access";
import { buildClaimVisibilitySql } from "./client-zone";
import {
  CLAIM_BUSINESS_LINE_LABELS,
  CLAIM_CAUSE_LABELS,
  CLAIM_DECISION_LABELS,
  CLAIM_FAULT_LABELS,
  CLAIM_SERVICE_TYPE_LABELS,
  readClaimAgentMeta,
} from "./claim-agent-fields";
import { emptyClientEnrichment, loadClaimClientEnrichmentByGuids, mergeClientEnrichment } from "./claim-client-enrich";
import {
  ORK_CATEGORIES,
  ORK_EXPERT_CATEGORY_LABELS,
  ORK_TYPES,
} from "./format";
import { formatOrkStageAgentLine, resolveOrkAgentTitle } from "./stage-catalog";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { actorIsProjectExpert } from "./profile-roles";
import {
  canArchiveDeleteClaims,
  canManageDeletedClaims,
  ORK_CLAIM_SOFT_DELETE_RETENTION_DAYS,
} from "./claim-lifecycle";
import { loadOrkSettings } from "./service";
import { loadAgentLinkStatus } from "./agent-link-status";
import { manualLeadExecutorLabel } from "./claim-manual-lead";
import { fallbackP4ReachedAt, firstP4ReachedAtFromEvents, type ClaimEventRow } from "./claim-stage-scale";
import { computeClaimSla, slaNormsFromSettings, type SlaState } from "./sla";
import { computeClaimIntake } from "./claim-intake";
import { parseIntakeJsonFields } from "./claim-intake-guard";

export const CLAIMS_LIST_MAX_ROWS = 3000;

function claimsListFetchLimit(): number {
  if (process.env.NODE_ENV !== "test") return CLAIMS_LIST_MAX_ROWS;
  const testCap = Number(process.env.ORK_CLAIMS_LIST_MAX_TEST);
  return testCap > 0 ? testCap : CLAIMS_LIST_MAX_ROWS;
}

const MSK_MONTHS = [
  "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
  "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь",
];

type ApprovalAgg = {
  waiting_me: boolean;
  waiting_others: boolean;
  awaiting_second: boolean;
  wait_names: string[];
};

function stageGroup(stage: string | null): "P" | "M" | "F" | "" {
  if (!stage) return "";
  if (stage.startsWith("F")) return "F";
  if (stage.startsWith("M")) return "M";
  return "P";
}

function clientTypeLabel(isTop: boolean, isKey: boolean): string {
  if (isTop) return "ТОП";
  if (isKey) return "Ключевой";
  return "Обычный";
}

function formatAcceptMonth(d: Date | null): string | null {
  if (!d) return null;
  const msk = new Date(d.toLocaleString("en-US", { timeZone: "Europe/Moscow" }));
  const y = msk.getFullYear();
  const m = msk.getMonth();
  return `${MSK_MONTHS[m]} ${y}`;
}

function mapDecisionChannel(ch: string | null): string | null {
  if (!ch) return null;
  if (ch === "max" || ch === "telegram") return "MAX";
  if (ch === "lk") return "ЛК";
  return null;
}

export function computeListStatus(input: {
  closed: boolean;
  waitingMe: boolean;
  waitingOthers: boolean;
  waitingClient: boolean;
  agentStatusLabel: string | null;
}): string {
  if (input.closed) return "Закрыта";
  if (input.waitingMe) return "Ждёт вас";
  if (input.waitingOthers) return "Ждёт согласования";
  if (input.waitingClient) return "Ждём: клиент";
  const label = (input.agentStatusLabel || "").trim();
  if (label) return label;
  return "В работе";
}

export function intakeMissingListLabel(count: number): string | null {
  if (count <= 0) return null;
  if (count === 1) return "не хватает 1 поля";
  return `не хватает ${count} полей`;
}

function slaBucket(closed: boolean, sla: SlaState): string {
  if (closed) return "";
  if (sla === "overdue") return "overdue";
  if (sla === "warn") return "warn";
  return "ok";
}

export type OrkClaimListItem = Record<string, unknown>;

export type OrkClaimsListResponse = {
  items: OrkClaimListItem[];
  truncated: boolean;
  tabs: { open: number; waiting_me: number; overdue: number; closed: number; arch: number };
  capabilities: { archive_actions: boolean; manage_deleted: boolean };
  agent_link: Awaited<ReturnType<typeof loadAgentLinkStatus>>;
};

export async function loadOrkClaimsList(pool: Pool, actor: OrkActor): Promise<OrkClaimsListResponse> {
  const scope = await buildClaimVisibilitySql(pool, actor, 1);
  const params = [...scope.params];
  const limitParam = params.length + 1;
  const agentCatalog = await loadOrkAgentTitleCatalog(pool);
  const agentLink = await loadAgentLinkStatus(pool);
  const slaSettings = await loadOrkSettings(pool);
  const slaNorms = slaNormsFromSettings(slaSettings);
  const isExpert = actorIsProjectExpert(actor.orkRoles);
  const hideContacts = !canSeeClientContacts(actor);
  const manageDeleted = canManageDeletedClaims(actor);
  const archiveActions = canArchiveDeleteClaims(actor) && !isExpert;
  const lifecycleSql = isExpert
    ? "c.archived_at IS NULL AND c.deleted_at IS NULL"
  : manageDeleted
      ? "(c.deleted_at IS NULL OR c.deleted_at IS NOT NULL)"
      : "c.deleted_at IS NULL";

  const r = await pool.query(
    `SELECT c.id::text, c.claim_no, c.b24_task_id::text, c.client_name, c.client_inn, c.client_phone,
            c.client_is_top, c.client_is_key, c.manager_name, c.stage, c.category, c.claim_type,
            c.fields, c.amount_estimate::float8 AS amount_estimate, c.repeat_of::text[],
            c.current_agent_code, c.agent_status, c.agent_status_label, c.appeal_created_at, c.created_at, c.updated_at,
            c.closed_at, c.sla, c.lk_client_guid::text,
            c.srv_contractor_name, c.responsible_user_id::text, ru.full_name AS responsible_full_name,
            c.manual_by::text, mu.full_name AS manual_by_name, c.lk_source,
            c.archived_at, c.archive_reason, c.deleted_at, c.delete_reason,
            au.full_name AS archived_by_name, du.full_name AS deleted_by_name,
            c.b24_task_title, c.intake_no_data, c.intake_flags, c.waiting_client,
            NULLIF(TRIM(ag.title), '') AS stage_agent_title
       FROM ork_claims c
       LEFT JOIN ork_agents ag ON ag.code = c.current_agent_code AND ag.section = 'ork'
       LEFT JOIN users ru ON ru.id = c.responsible_user_id
       LEFT JOIN users mu ON mu.id = c.manual_by
       LEFT JOIN users au ON au.id = c.archived_by
       LEFT JOIN users du ON du.id = c.deleted_by
      WHERE (${scope.sql}) AND (${lifecycleSql})
      ORDER BY c.updated_at DESC
      LIMIT $${limitParam}`,
    [...params, claimsListFetchLimit() + 1],
  );
  const fetchLimit = claimsListFetchLimit();
  const truncated = r.rows.length > fetchLimit;
  const rows = truncated ? r.rows.slice(0, fetchLimit) : r.rows;
  const claimIds = rows.map((row) => row.id as string);
  const guids = [...new Set(rows.map((row) => row.lk_client_guid as string | null).filter(Boolean))] as string[];

  const enrichMap = await loadClaimClientEnrichmentByGuids(pool, guids);

  const approvalMap = new Map<string, ApprovalAgg>();
  if (claimIds.length) {
    const apr = await pool.query<{
      claim_id: string;
      approver_name: string;
      decision: string | null;
      closed_without_decision: boolean;
      is_me: boolean;
      awaiting_second: boolean;
      status: string;
    }>(
      `SELECT a.claim_id::text, u.full_name AS approver_name, aa.decision, aa.closed_without_decision,
              a.awaiting_second, a.status,
              (aa.user_id = $2::uuid OR EXISTS (
                 SELECT 1 FROM user_work_settings ws
                  WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $2::uuid
               )) AS is_me
         FROM ork_approvals a
         JOIN ork_approval_approvers aa ON aa.approval_id = a.id
         JOIN users u ON u.id = aa.user_id
        WHERE a.claim_id = ANY($1::uuid[]) AND a.status = 'pending'`,
      [claimIds, actor.userId],
    );
    for (const row of apr.rows) {
      const agg = approvalMap.get(row.claim_id) ?? {
        waiting_me: false,
        waiting_others: false,
        awaiting_second: false,
        wait_names: [],
      };
      if (row.decision === null && !row.closed_without_decision) {
        agg.wait_names.push(row.approver_name);
        if (row.is_me) agg.waiting_me = true;
        else agg.waiting_others = true;
      }
      if (row.awaiting_second && row.is_me && row.decision !== null) {
        agg.awaiting_second = true;
      }
      approvalMap.set(row.claim_id, agg);
    }
    const qRows = await pool.query<{
      claim_id: string;
      addressee_name: string;
      is_me: boolean;
    }>(
      `SELECT q.claim_id::text, u.full_name AS addressee_name,
              (q.addressee_user_id = $2::uuid OR EXISTS (
                 SELECT 1 FROM user_work_settings ws
                  WHERE ws.user_id = q.addressee_user_id AND ws.absent AND ws.deputy_user_id = $2::uuid
               )) AS is_me
         FROM ork_agent_questions q
         JOIN users u ON u.id = q.addressee_user_id
        WHERE q.claim_id = ANY($1::uuid[]) AND q.status = 'open'`,
      [claimIds, actor.userId],
    );
    for (const row of qRows.rows) {
      const agg = approvalMap.get(row.claim_id) ?? {
        waiting_me: false,
        waiting_others: false,
        awaiting_second: false,
        wait_names: [],
      };
      agg.wait_names.push(row.addressee_name);
      if (row.is_me) agg.waiting_me = true;
      else agg.waiting_others = true;
      approvalMap.set(row.claim_id, agg);
    }
  }

  const expertSet = new Set<string>();
  if (claimIds.length) {
    const ex = await pool.query<{ claim_id: string }>(
      `SELECT DISTINCT claim_id::text FROM ork_claim_expert_requests WHERE claim_id = ANY($1::uuid[])
       UNION
       SELECT DISTINCT e.claim_id::text FROM ork_claim_events e
        JOIN ork_profiles p ON p.user_id = e.actor_user_id
        WHERE e.claim_id = ANY($1::uuid[])
          AND e.kind IN ('comment', 'expert_answered')
          AND ('project_expert' = ANY (p.ork_roles) OR p.ork_role = 'project_expert')`,
      [claimIds],
    );
    for (const row of ex.rows) expertSet.add(row.claim_id);
  }

  const p4AtMap = new Map<string, Date>();
  if (claimIds.length) {
    const evRows = await pool.query<{
      claim_id: string;
      kind: string;
      payload: unknown;
      agent_code: string | null;
      created_at: Date;
    }>(
      `SELECT claim_id::text, kind, payload, agent_code, created_at
         FROM ork_claim_events
        WHERE claim_id = ANY($1::uuid[])
          AND kind IN ('claim_upsert', 'claim_stage_human')
        ORDER BY claim_id, created_at ASC`,
      [claimIds],
    );
    const eventsByClaim = new Map<string, ClaimEventRow[]>();
    for (const row of evRows.rows) {
      const list = eventsByClaim.get(row.claim_id) ?? [];
      list.push({
        kind: row.kind,
        payload: row.payload,
        agent_code: row.agent_code,
        created_at: row.created_at,
      });
      eventsByClaim.set(row.claim_id, list);
    }
    for (const row of rows) {
      const id = row.id as string;
      const fromEvents = firstP4ReachedAtFromEvents(eventsByClaim.get(id) ?? []);
      const p4At = fromEvents ?? fallbackP4ReachedAt({
        stage: row.stage as string | null,
        closed_at: row.closed_at as Date | null,
        updated_at: row.updated_at as Date | null,
      });
      if (p4At) p4AtMap.set(id, p4At);
    }
  }

  const channelMap = new Map<string, string>();
  if (claimIds.length) {
    const ch = await pool.query<{ claim_id: string; channel: string }>(
      `SELECT DISTINCT ON (a.claim_id) a.claim_id::text, aa.channel
         FROM ork_approvals a
         JOIN ork_approval_approvers aa ON aa.approval_id = a.id
        WHERE a.claim_id = ANY($1::uuid[]) AND a.status = 'decided' AND aa.decision IS NOT NULL
        ORDER BY a.claim_id, aa.decided_at DESC NULLS LAST`,
      [claimIds],
    );
    for (const row of ch.rows) {
      const mapped = mapDecisionChannel(row.channel);
      if (mapped) channelMap.set(row.claim_id, mapped);
    }
  }

  const mediaKindsByClaim = new Map<string, Set<string>>();
  if (claimIds.length) {
    const mediaRows = await pool.query<{ claim_id: string; kind: string }>(
      `SELECT claim_id::text, kind FROM ork_claim_attachments
        WHERE claim_id = ANY($1::uuid[]) AND kind IN ('image', 'video')`,
      [claimIds],
    );
    for (const m of mediaRows.rows) {
      const set = mediaKindsByClaim.get(m.claim_id) ?? new Set<string>();
      set.add(m.kind);
      mediaKindsByClaim.set(m.claim_id, set);
    }
  }

  let tabs = { open: 0, waiting_me: 0, overdue: 0, closed: 0, arch: 0 };
  const retentionMs = ORK_CLAIM_SOFT_DELETE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const items: OrkClaimListItem[] = rows.map((row) => {
    const id = row.id as string;
    const fields = (row.fields ?? {}) as Record<string, unknown>;
    const meta = readClaimAgentMeta(fields);
    const clientExt = (fields.client_ext ?? {}) as Record<string, unknown>;
    const guid = row.lk_client_guid as string | null;
    const enrich = guid ? mergeClientEnrichment(enrichMap.get(guid) ?? emptyClientEnrichment, clientExt, String(row.manager_name ?? "")) : mergeClientEnrichment(emptyClientEnrichment, clientExt, String(row.manager_name ?? ""));
    const archivedAt = row.archived_at as Date | null;
    const deletedAt = row.deleted_at as Date | null;
    const isArchivedRow = archivedAt != null;
    const isDeletedRow = deletedAt != null;
    const isActiveRow = !isArchivedRow && !isDeletedRow;
    const closed = Boolean(row.closed_at);
    const slaComputed = computeClaimSla({
      stage: row.stage as string | null,
      sla: row.sla,
      closedAt: row.closed_at as Date | null,
      norms: slaNorms,
    });
    const apr = approvalMap.get(id);
    const waitingMe = Boolean(apr?.waiting_me);
    const waitingOthers = Boolean(apr?.waiting_others);
    const waitingClient = Boolean(row.waiting_client) && !waitingMe && !waitingOthers;
    const status = computeListStatus({
      closed,
      waitingMe,
      waitingOthers,
      waitingClient,
      agentStatusLabel: row.agent_status_label as string | null,
    });
    let intake_missing_label: string | null = null;
    if (row.stage === "P1" && !closed) {
      const { intake_no_data, intake_flags } = parseIntakeJsonFields(row.intake_no_data, row.intake_flags);
      const mediaArr = fields.media;
      const intake = computeClaimIntake({
        client_name: String(row.client_name ?? ""),
        client_phone: String(row.client_phone ?? ""),
        manager_name: String(row.manager_name ?? ""),
        category: row.category as string | null,
        fields,
        intake_no_data,
        intake_flags,
        attachment_kinds: mediaKindsByClaim.get(id) ?? new Set(),
        has_media_links: Array.isArray(mediaArr) && mediaArr.length > 0,
        closed: false,
      });
      intake_missing_label = intakeMissingListLabel(intake.missing.length);
    }
    const repeat = Array.isArray(row.repeat_of) && (row.repeat_of as string[]).length > 0;
    const slaKey = slaBucket(closed, slaComputed.sla);
    if (isActiveRow) {
      if (closed) tabs.closed += 1;
      else {
        tabs.open += 1;
        if (waitingMe) tabs.waiting_me += 1;
        if (slaKey === "overdue") tabs.overdue += 1;
      }
    } else if (!isExpert) {
      const inArchiveTab = isDeletedRow ? manageDeleted : isArchivedRow;
      if (inArchiveTab) tabs.arch += 1;
    }
    const category = row.category as string | null;
    const catLabel = category ? ORK_CATEGORIES[category] ?? category : "";
    const typeCode = row.claim_type as string | null;
    const agentStatusCode = String(row.agent_status ?? "").trim();
    const stageLabels = formatOrkStageAgentLine({
      stage: row.stage as string | null,
      category,
      agent_code: row.current_agent_code as string | null,
      catalog: agentCatalog,
    });
    const currentAgentTitle = resolveOrkAgentTitle(
      row.current_agent_code as string | null,
      [{ code: String(row.current_agent_code ?? ""), title: String(row.stage_agent_title ?? "") }, ...agentCatalog],
    );
    const stageAgentTitle = closed ? null : (currentAgentTitle ?? stageLabels.agent_title);
    const agentFault = !closed && Boolean(row.current_agent_code) && (
      agentStatusCode === "error"
      || agentStatusCode === "stuck"
      || (!stageAgentTitle && agentStatusCode !== "" && agentStatusCode !== "ok")
    );
    const agentTitle = agentFault
      ? (stageAgentTitle ?? resolveOrkAgentTitle(row.current_agent_code as string | null, agentCatalog) ?? String(row.current_agent_code))
      : null;
    const manualBy = row.manual_by as string | null;
    const manualExecutor = manualBy
      ? manualLeadExecutorLabel(manualBy, row.manual_by_name as string | null, actor.userId)
      : null;
    const agentLinkDown = !closed && !manualBy && !agentLink.healthy && agentLink.executor === "agents";
    const agentListValue = closed
      ? (manualExecutor ?? agentTitle)
      : manualExecutor ?? (stageAgentTitle ?? agentTitle);

    const item: OrkClaimListItem = {
      id,
      b24_task_id: row.b24_task_id,
      num: row.claim_no,
      type: typeCode,
      type_label: typeCode ? ORK_TYPES[typeCode] ?? typeCode : "",
      stage: row.stage,
      stage_title: stageLabels.stage_title,
      stage_name: stageLabels.stage_name,
      stage_group: stageGroup(row.stage as string | null),
      status,
      agent: agentListValue,
      manual_lead: manualBy ? 1 : 0,
      manual_executor: manualExecutor,
      source: row.lk_source === "lk" ? "ЛК" : "Б24",
      agent_link_down: agentLinkDown ? 1 : 0,
      resp: hideContacts ? null : (row.responsible_full_name as string | null),
      cause: meta.cause ? CLAIM_CAUSE_LABELS[meta.cause] : null,
      fault: meta.fault ? CLAIM_FAULT_LABELS[meta.fault] : null,
      decision: meta.decision ? CLAIM_DECISION_LABELS[meta.decision] : null,
      repeat: repeat ? 1 : 0,
      expert: expertSet.has(id) ? "Да" : "Нет",
      contr: row.category === "SRV" ? (row.srv_contractor_name as string || null) : null,
      svc: meta.service_type ? CLAIM_SERVICE_TYPE_LABELS[meta.service_type] : null,
      cat: catLabel,
      product: typeof fields.product === "string" ? fields.product : "",
      defect: meta.defect ?? null,
      factory: meta.factory ?? null,
      biz: meta.business_line ? CLAIM_BUSINESS_LINE_LABELS[meta.business_line] : null,
      biz_code: meta.business_line ?? null,
      terr: enrich.territory,
      mgr: enrich.manager_name,
      regional: enrich.regional_name,
      rop: enrich.rop_name,
      client: row.client_name || "Клиент не указан",
      client_raw: row.client_name,
      b24_task_title: row.client_name ? null : String(row.b24_task_title ?? ""),
      intake_missing_label,
      legal: enrich.legal_name,
      ctype: clientTypeLabel(Boolean(row.client_is_top), Boolean(row.client_is_key)),
      ccat: enrich.client_category,
      city: enrich.city,
      cstat: enrich.client_status,
      pay: enrich.payment_type,
      inn: hideContacts ? null : (row.client_inn as string) || null,
      phone: hideContacts ? null : (row.client_phone as string) || null,
      sla: slaKey,
      sla_due_at: slaComputed.sla_due_at,
      amount: row.amount_estimate ?? null,
      created: row.appeal_created_at ?? row.created_at,
      p4_at: p4AtMap.get(id) ?? null,
      due: slaComputed.sla_due_at,
      closed: row.closed_at,
      month: formatAcceptMonth((row.appeal_created_at ?? row.created_at) as Date | null),
      waits: apr?.wait_names?.length ? apr.wait_names : null,
      second: apr?.awaiting_second ? 1 : 0,
      channel: channelMap.get(id) ?? null,
      updated_at: row.updated_at,
      current_agent_code: row.current_agent_code,
      agent_status: row.agent_status,
      category,
      waiting_me: waitingMe,
      client_is_top: row.client_is_top,
      client_is_key: row.client_is_key,
      list_bucket: isActiveRow ? "active" : "archive",
      archived_at: archivedAt,
      archive_reason: row.archive_reason ?? null,
      archived_by_name: row.archived_by_name ?? null,
      deleted_at: isDeletedRow && manageDeleted ? deletedAt : null,
      delete_reason: isDeletedRow && manageDeleted ? row.delete_reason ?? null : null,
      deleted_by_name: isDeletedRow && manageDeleted ? row.deleted_by_name ?? null : null,
      purge_due_at:
        isDeletedRow && manageDeleted && deletedAt
          ? new Date(deletedAt.getTime() + retentionMs)
          : null,
    };
    if (isExpert && category) {
      item.cat = ORK_EXPERT_CATEGORY_LABELS[category as keyof typeof ORK_EXPERT_CATEGORY_LABELS] ?? catLabel;
    }
    return item;
  });

  return {
    items,
    truncated,
    tabs,
    capabilities: { archive_actions: archiveActions, manage_deleted: manageDeleted },
    agent_link: agentLink,
  };
}