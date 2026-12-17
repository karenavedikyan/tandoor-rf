import type { Pool } from "pg";
import type { OrkActor } from "./access";
import { buildClaimVisibilitySql } from "./client-zone";
import { loadOrkClaimsList, type OrkClaimListItem } from "./claims-list";
import { ORK_ROLE_LABELS, type OrkRole } from "./format";
import { orkStageTitle } from "./stage-catalog";
import { lkRoleFromOrkProfile } from "./approver-role";
import { loadOrkSettings } from "./service";
import {
  normWindowMs,
  slaKindForStage,
  slaNormsFromSettings,
  type ClaimSlaKind,
  type SlaNorms,
} from "./sla";

const STAGE_GROUPS: Array<{ code: string; title: string; codes: readonly string[] }> = [
  { code: "P1", title: "Приём", codes: ["P1"] },
  { code: "P2", title: "Классификация", codes: ["P2"] },
  { code: "P3", title: "Проверка", codes: ["P3"] },
  { code: "M1–M5", title: "Механика", codes: ["M1", "M2", "M3", "M4", "M5"] },
  { code: "F1–F5", title: "Фабрика", codes: ["F1", "F2", "F3", "F4", "F5"] },
  { code: "P4", title: "Решение", codes: ["P4"] },
  { code: "P5", title: "Исполнение", codes: ["P5"] },
  { code: "P6", title: "Контроль сроков", codes: ["P6"] },
];

const NORM_STAGE_CODES: Record<ClaimSlaKind, readonly string[]> = {
  client_reply: ["P1", "P2", "P3"],
  materials: ["M1", "M2", "M3", "M4", "M5"],
  decision: ["P4", "P5", "P6", "P7"],
  factory: ["F1", "F2", "F3", "F4", "F5"],
};

const NORM_LABELS: Record<ClaimSlaKind, { title: string; subtitle: string }> = {
  client_reply: { title: "Ответ клиенту", subtitle: "норма 2 ч · P1–P3" },
  materials: { title: "Материалы", subtitle: "2 дн · M1–M5" },
  decision: { title: "Решение", subtitle: "1 дн · P4–P7" },
  factory: { title: "Фабрика", subtitle: "2 дн · F1–F5" },
};

const MS_30D = 30 * 24 * 60 * 60 * 1000;

export function formatDashAmountShort(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "0";
  if (amount < 1000) return `${Math.round(amount)}`;
  const thousands = amount / 1000;
  if (amount < 1_000_000) {
    const rounded = thousands >= 100 ? Math.round(thousands) : Math.round(thousands * 10) / 10;
    const text = Number.isInteger(rounded) ? String(rounded) : String(rounded).replace(".", ",");
    return `${text} тыс.`;
  }
  const millions = amount / 1_000_000;
  const rounded = millions >= 100 ? Math.round(millions) : Math.round(millions * 10) / 10;
  const text = Number.isInteger(rounded) ? String(rounded) : String(rounded).replace(".", ",");
  return `${text} млн`;
}

export function formatDashDurationMs(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 1) return "< 1 мин";
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours && mins) return `${hours} ч ${mins} мин`;
  if (hours) return `${hours} ч`;
  return `${mins} мин`;
}

function normSubtitle(kind: ClaimSlaKind, norms: SlaNorms): string {
  switch (kind) {
    case "client_reply":
      return `норма ${norms.clientReplyHours} ч · P1–P3`;
    case "materials":
      return `норма ${norms.materialsDays} дн · M1–M5`;
    case "decision":
      return `норма ${norms.decisionDays} дн · P4–P7`;
    case "factory":
      return `норма ${norms.factoryDays} дн · F1–F5`;
  }
}

function isWaitingDecision(row: OrkClaimListItem): boolean {
  const status = String(row.status ?? "");
  return status === "Ждёт вас" || status === "Ждёт согласования";
}

function rowAmount(row: OrkClaimListItem): number {
  const n = Number(row.amount);
  return Number.isFinite(n) ? n : 0;
}

type StageEventRow = {
  claim_id: string;
  kind: string;
  payload: unknown;
  created_at: Date;
  closed_at: Date | null;
};

function stageFromEvent(ev: StageEventRow): string {
  const payload =
    ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
      ? (ev.payload as Record<string, unknown>)
      : {};
  const stage = typeof payload.stage === "string" ? payload.stage.trim() : "";
  return stage;
}

function buildStageSegments(events: StageEventRow[], now: Date): Array<{ stage: string; start: Date; end: Date }> {
  const stageEvents = events
    .filter((e) => e.kind === "claim_upsert" || e.kind === "claim_stage_human")
    .slice()
    .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
  const segments: Array<{ stage: string; start: Date; end: Date }> = [];
  for (let i = 0; i < stageEvents.length; i += 1) {
    const stage = stageFromEvent(stageEvents[i]!);
    if (!stage) continue;
    const start = stageEvents[i]!.created_at;
    const next = stageEvents[i + 1];
    const end = next?.created_at ?? events[0]?.closed_at ?? now;
    segments.push({ stage, start, end });
  }
  return segments;
}

function computeNormStats(
  segmentsByClaim: Map<string, Array<{ stage: string; start: Date; end: Date }>>,
  norms: SlaNorms,
  now: Date,
): Record<
  ClaimSlaKind,
  { on_time_pct: number | null; avg_overdue_ms: number | null; completed: number }
> {
  const since = now.getTime() - MS_30D;
  const acc: Record<
    ClaimSlaKind,
    { completed: number; onTime: number; overdueSum: number; overdueCount: number }
  > = {
    client_reply: { completed: 0, onTime: 0, overdueSum: 0, overdueCount: 0 },
    materials: { completed: 0, onTime: 0, overdueSum: 0, overdueCount: 0 },
    decision: { completed: 0, onTime: 0, overdueSum: 0, overdueCount: 0 },
    factory: { completed: 0, onTime: 0, overdueSum: 0, overdueCount: 0 },
  };

  for (const segments of segmentsByClaim.values()) {
    for (const seg of segments) {
      const endMs = seg.end.getTime();
      if (endMs < since) continue;
      const kind = slaKindForStage(seg.stage);
      if (!NORM_STAGE_CODES[kind].includes(seg.stage)) continue;
      const duration = endMs - seg.start.getTime();
      if (duration < 0) continue;
      const normMs = normWindowMs(kind, norms);
      if (normMs <= 0) continue;
      acc[kind].completed += 1;
      if (duration <= normMs) acc[kind].onTime += 1;
      else {
        acc[kind].overdueCount += 1;
        acc[kind].overdueSum += duration - normMs;
      }
    }
  }

  const out = {} as Record<ClaimSlaKind, { on_time_pct: number | null; avg_overdue_ms: number | null; completed: number }>;
  for (const kind of Object.keys(acc) as ClaimSlaKind[]) {
    const row = acc[kind];
    out[kind] = {
      completed: row.completed,
      on_time_pct: row.completed ? Math.round((row.onTime / row.completed) * 100) : null,
      avg_overdue_ms: row.overdueCount ? Math.round(row.overdueSum / row.overdueCount) : null,
    };
  }
  return out;
}

function approverRoleLabel(orkRole: string | null, userRole: string, orkRoles: string[] | null): string {
  const roles = (orkRoles ?? []).filter(Boolean) as OrkRole[];
  const primary = (orkRole as OrkRole | null) ?? roles[0] ?? null;
  if (primary && ORK_ROLE_LABELS[primary]) return ORK_ROLE_LABELS[primary];
  const lk = lkRoleFromOrkProfile(orkRole, userRole);
  if (lk === "rop") return "РОП";
  if (lk === "director") return "Директор";
  if (lk === "regional_manager") return "Региональный менеджер";
  if (lk === "manager") return "Менеджер";
  if (lk === "logistic") return "Логистика";
  if (lk === "ork_specialist") return "Специалист ОРК";
  return userRole;
}

export type OrkDashboardResponse = {
  norms: SlaNorms;
  summary: {
    open: number;
    overdue: number;
    waiting_decision: number;
    amount_in_work: number;
    amount_in_work_label: string;
  };
  more: { warn: number; avg_approval_ms: number | null; closed_30d: number };
  sla_norms: Array<{
    kind: ClaimSlaKind;
    title: string;
    subtitle: string;
    open: number;
    warn: number;
    overdue: number;
    on_time_pct_30d: number | null;
    avg_overdue_ms: number | null;
    stage_filter: string;
  }>;
  stages: Array<{ code: string; title: string; count: number; overdue: number; stage_filter: string }>;
  agents: Array<{
    code: string;
    title: string;
    count: number;
    overdue: number;
    waiting_you: number;
    agent_filter: string;
  }>;
  approvers: Array<{
    user_id: string;
    name: string;
    role: string;
    decisions: number;
    avg_ms: number;
    ok: number;
    edit: number;
    no: number;
    ok_pct: number;
    edit_pct: number;
    no_pct: number;
  }>;
  approver_totals: {
    decisions: number;
    ok_pct: number;
    edit_pct: number;
    no_pct: number;
  };
  slice_items: OrkClaimListItem[];
};

const SLICE_KEYS = [
  "biz", "cat", "type_label", "stage_name", "status", "agent", "resp", "cause", "fault", "decision", "repeat",
  "expert", "contr", "svc", "product", "defect", "factory", "terr", "mgr", "regional", "rop", "client", "legal",
  "ctype", "ccat", "city", "cstat", "pay", "sla", "amount", "month", "waits", "second", "channel", "stage",
] as const;

function pickSliceItem(row: OrkClaimListItem): OrkClaimListItem {
  const out: OrkClaimListItem = { id: row.id };
  for (const k of SLICE_KEYS) {
    if (row[k] !== undefined) out[k] = row[k];
  }
  out.closed = row.closed;
  out.sla = row.sla;
  out.waiting_me = row.waiting_me;
  return out;
}

export async function loadOrkDashboard(pool: Pool, actor: OrkActor, now = new Date()): Promise<OrkDashboardResponse> {
  const list = await loadOrkClaimsList(pool, actor);
  const settings = await loadOrkSettings(pool);
  const norms = slaNormsFromSettings(settings);
  const openRows = list.items.filter((r) => r.list_bucket !== "archive" && !r.closed);
  const since30 = new Date(now.getTime() - MS_30D);

  let overdue = 0;
  let waitingDecision = 0;
  let amountInWork = 0;
  let warn = 0;
  const stageAgg = new Map<string, { count: number; overdue: number }>();
  const agentAgg = new Map<string, { title: string; count: number; overdue: number; waiting_you: number }>();
  const openClaimIds: string[] = [];

  for (const row of openRows) {
    openClaimIds.push(String(row.id));
    if (row.sla === "overdue") overdue += 1;
    if (row.sla === "warn") warn += 1;
    if (isWaitingDecision(row)) waitingDecision += 1;
    amountInWork += rowAmount(row);

    const stageCode = String(row.stage ?? "").trim();
    if (stageCode) {
      const bucket = stageAgg.get(stageCode) ?? { count: 0, overdue: 0 };
      bucket.count += 1;
      if (row.sla === "overdue") bucket.overdue += 1;
      stageAgg.set(stageCode, bucket);
    }

    const agentCode = String(row.current_agent_code ?? "").trim();
    const agentTitle = String(row.agent ?? "").trim();
    if (agentCode || agentTitle) {
      const key = agentCode || agentTitle;
      const bucket = agentAgg.get(key) ?? {
        title: agentTitle || agentCode,
        count: 0,
        overdue: 0,
        waiting_you: 0,
      };
      bucket.count += 1;
      if (row.sla === "overdue") bucket.overdue += 1;
      if (row.waiting_me) bucket.waiting_you += 1;
      agentAgg.set(key, bucket);
    }
  }

  const closed30d = list.items.filter((r) => {
    if (r.list_bucket === "archive") return false;
    if (!r.closed) return false;
    const closed = new Date(String(r.closed));
    return !Number.isNaN(closed.getTime()) && closed >= since30;
  }).length;

  const slaNormOpen: Record<ClaimSlaKind, { open: number; warn: number; overdue: number }> = {
    client_reply: { open: 0, warn: 0, overdue: 0 },
    materials: { open: 0, warn: 0, overdue: 0 },
    decision: { open: 0, warn: 0, overdue: 0 },
    factory: { open: 0, warn: 0, overdue: 0 },
  };

  for (const row of openRows) {
    const kind = slaKindForStage(String(row.stage ?? "") || null);
    slaNormOpen[kind].open += 1;
    if (row.sla === "warn") slaNormOpen[kind].warn += 1;
    if (row.sla === "overdue") slaNormOpen[kind].overdue += 1;
  }

  const scope = await buildClaimVisibilitySql(pool, actor, 2);
  const visParams = [...scope.params];
  const visSql = scope.sql;

  const segmentsByClaim = new Map<string, Array<{ stage: string; start: Date; end: Date }>>();
  if (openClaimIds.length || list.items.length) {
    const allIds = list.items.map((r) => String(r.id));
    const ev = await pool.query<StageEventRow>(
      `SELECT e.claim_id::text, e.kind, e.payload, e.created_at, c.closed_at
         FROM ork_claim_events e
         JOIN ork_claims c ON c.id = e.claim_id
        WHERE e.claim_id = ANY($1::uuid[])
          AND e.kind IN ('claim_upsert', 'claim_stage_human')
          AND (${visSql})
        ORDER BY e.claim_id, e.created_at`,
      [allIds, ...visParams],
    );
    const byClaim = new Map<string, StageEventRow[]>();
    for (const row of ev.rows) {
      if (!byClaim.has(row.claim_id)) byClaim.set(row.claim_id, []);
      byClaim.get(row.claim_id)!.push(row);
    }
    for (const [claimId, events] of byClaim) {
      segmentsByClaim.set(claimId, buildStageSegments(events, now));
    }
  }
  const normStats = computeNormStats(segmentsByClaim, norms, now);

  const agentCatalog = await pool.query<{ code: string; title: string }>(
    `SELECT code, title FROM ork_agents WHERE section = 'ork' AND active ORDER BY sort_order, code`,
  );

  const agents = agentCatalog.rows.map((ag) => {
    const bucket = agentAgg.get(ag.code);
    const title = ag.title.trim() || ag.code;
    return {
      code: ag.code,
      title,
      count: bucket?.count ?? 0,
      overdue: bucket?.overdue ?? 0,
      waiting_you: bucket?.waiting_you ?? 0,
      agent_filter: title,
    };
  });

  const stages = STAGE_GROUPS.map((group) => {
    let count = 0;
    let overdue = 0;
    const names: string[] = [];
    for (const code of group.codes) {
      const agg = stageAgg.get(code);
      if (agg) {
        count += agg.count;
        overdue += agg.overdue;
      }
      names.push(orkStageTitle(code));
    }
    return {
      code: group.code,
      title: group.title,
      count,
      overdue,
      stage_filter: names.join("|"),
    };
  });

  const stageNamesForKind = (kind: ClaimSlaKind) =>
    NORM_STAGE_CODES[kind].map((c) => orkStageTitle(c)).join("|");

  const sla_norms = (Object.keys(NORM_LABELS) as ClaimSlaKind[]).map((kind) => {
    const stats = normStats[kind];
    const counts = slaNormOpen[kind];
    return {
      kind,
      title: NORM_LABELS[kind].title,
      subtitle: normSubtitle(kind, norms),
      open: counts.open,
      warn: counts.warn,
      overdue: counts.overdue,
      on_time_pct_30d: stats.completed ? stats.on_time_pct : null,
      avg_overdue_ms: stats.completed ? stats.avg_overdue_ms : null,
      stage_filter: stageNamesForKind(kind),
    };
  });

  const scopeApr = await buildClaimVisibilitySql(pool, actor, 1);
  const aprVisParams = [...scopeApr.params];
  const aprVisSql = scopeApr.sql;
  const aprSinceParam = aprVisParams.length + 1;

  const apr = await pool.query<{
    user_id: string;
    full_name: string;
    user_role: string;
    ork_role: string | null;
    ork_roles: string[] | null;
    decision: string;
    created_at: Date;
    decided_at: Date;
  }>(
    `SELECT aa.user_id::text, u.full_name, u.role AS user_role, p.ork_role, p.ork_roles,
            aa.decision, a.created_at, aa.decided_at
       FROM ork_approval_approvers aa
       JOIN ork_approvals a ON a.id = aa.approval_id
       JOIN ork_claims c ON c.id = a.claim_id
       JOIN users u ON u.id = aa.user_id
       LEFT JOIN ork_profiles p ON p.user_id = u.id
      WHERE aa.decision IS NOT NULL
        AND aa.decided_at >= $${aprSinceParam}::timestamptz
        AND (${aprVisSql})
      ORDER BY aa.decided_at DESC`,
    [...aprVisParams, since30.toISOString()],
  );

  let approvalMsSum = 0;
  let approvalMsCount = 0;
  const byApprover = new Map<
    string,
    { name: string; role: string; decisions: number; msSum: number; ok: number; edit: number; no: number }
  >();

  for (const row of apr.rows) {
    const ms = row.decided_at.getTime() - row.created_at.getTime();
    if (ms >= 0) {
      approvalMsSum += ms;
      approvalMsCount += 1;
    }
    const id = row.user_id;
    const bucket = byApprover.get(id) ?? {
      name: row.full_name,
      role: approverRoleLabel(row.ork_role, row.user_role, row.ork_roles),
      decisions: 0,
      msSum: 0,
      ok: 0,
      edit: 0,
      no: 0,
    };
    bucket.decisions += 1;
    if (ms >= 0) bucket.msSum += ms;
    if (row.decision === "ok") bucket.ok += 1;
    else if (row.decision === "edit") bucket.edit += 1;
    else if (row.decision === "no") bucket.no += 1;
    byApprover.set(id, bucket);
  }

  const approvers = [...byApprover.entries()]
    .map(([user_id, v]) => {
      const total = v.ok + v.edit + v.no;
      return {
        user_id,
        name: v.name,
        role: v.role,
        decisions: v.decisions,
        avg_ms: v.decisions ? Math.round(v.msSum / v.decisions) : 0,
        ok: v.ok,
        edit: v.edit,
        no: v.no,
        ok_pct: total ? Math.round((v.ok / total) * 100) : 0,
        edit_pct: total ? Math.round((v.edit / total) * 100) : 0,
        no_pct: total ? Math.round((v.no / total) * 100) : 0,
      };
    })
    .sort((a, b) => b.decisions - a.decisions || a.name.localeCompare(b.name, "ru"));

  const totOk = approvers.reduce((s, a) => s + a.ok, 0);
  const totEdit = approvers.reduce((s, a) => s + a.edit, 0);
  const totNo = approvers.reduce((s, a) => s + a.no, 0);
  const totDec = totOk + totEdit + totNo;

  return {
    norms,
    summary: {
      open: openRows.length,
      overdue,
      waiting_decision: waitingDecision,
      amount_in_work: amountInWork,
      amount_in_work_label: formatDashAmountShort(amountInWork),
    },
    more: {
      warn,
      avg_approval_ms: approvalMsCount ? Math.round(approvalMsSum / approvalMsCount) : null,
      closed_30d: closed30d,
    },
    sla_norms,
    stages,
    agents,
    approvers,
    approver_totals: {
      decisions: totDec,
      ok_pct: totDec ? Math.round((totOk / totDec) * 100) : 0,
      edit_pct: totDec ? Math.round((totEdit / totDec) * 100) : 0,
      no_pct: totDec ? Math.round((totNo / totDec) * 100) : 0,
    },
    slice_items: openRows.map(pickSliceItem),
  };
}