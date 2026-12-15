import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { attachAccessContext, blockPreviewWrites, type AccessRequest } from "../access/middleware";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { requireAuth } from "../middleware/auth";
import { csrfProtection } from "../middleware/csrf";
import { requireDatabaseReady } from "../middleware/database";
import { apiError } from "../shared/errors";
import { canEditOrkClaimSettings, canSeeClientContacts, hasOrkClaimTeamView, loadOrkActor, type OrkActor } from "./access";
import { loadBitrix24Config } from "../bitrix24/config";
import { findActiveSummaryPublicationMeta } from "../bitrix24/tasks/work-repository";
import { buildClaimVisibilitySql, canViewClaim } from "./claim-access";
import { attemptAgentDelivery } from "./agent-webhook";
import { writeOrkAudit } from "./audit";
import { loadAdminNotifySettings } from "./admin-copy";
import { loadOrkConfig } from "./config";
import {
  ORK_AGENT_STATE_LABELS,
  ORK_CATEGORIES,
  ORK_CLAIM_UI_STAGES,
  ORK_EXPERT_CATEGORY_LABELS,
  ORK_ROLES,
  ORK_ROLE_LABELS,
  ORK_STAGES,
  ORK_TYPES,
  shortPersonName,
  stageAgentTitleFromCatalog,
} from "./format";
import {
  listApprovalRulesForAgent,
  listApprovalSettings,
  listApproverOptions,
  listWebhookDeliveries,
  updateAdminNotifySettings,
  updateApprovalRule,
  updateSecondRule,
} from "./approval-settings";
import { formatAgentLinkLine, loadAgentLinkStatus } from "./agent-link-status";
import { countOpenOrkClaims } from "./executor";
import { enqueueAgentEvent, buildDeliveryId } from "./agent-webhook";
import { addClaimComment, loadOrkSettings, OrkError, patchClaimByHuman, recordDecision } from "./service";
import { loadSimilarClaimCases } from "./claim-similar";
import { isClaimProjectExpertEngaged } from "./claim-expert-engaged";
import {
  assignClaimResponsible,
  listOrkTeamAssignees,
  loadOpenExpertRequest,
  requestApprovalByHuman,
  requestClaimExpert,
} from "./claim-human-actions";
import { expertWantsClaim, listActiveProjectExperts } from "./expert-inform";
import { enrichClaimDrafts, decideUnlinkedDraft, firstDraftNeedingAction } from "./claim-draft-state";
import { actorIsProjectExpert } from "./profile-roles";
import {
  buildClaimStageHistory,
  buildClaimStageScale,
  buildClaimWaitingOn,
} from "./claim-stage-scale";
import { srvPaymentHint } from "./srv";
import { computeClaimSla, slaNormsFromSettings } from "./sla";
import { OrkValidationError, parseB24Id, parseExpertCategories, parseFactoryCoordinatorFlag, parseOrkRoles, parseText } from "./validate";

async function resolveApprovalActor(
  pool: Pool,
  approvalId: string,
  lkUserId: string,
): Promise<{ approverUserId: string; actorUserId: string; actorLabel: string } | null> {
  const direct = await pool.query("SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid", [approvalId, lkUserId]);
  if (direct.rowCount) {
    const name = await pool.query<{ full_name: string }>("SELECT full_name FROM users WHERE id=$1::uuid", [lkUserId]);
    return { approverUserId: lkUserId, actorUserId: lkUserId, actorLabel: name.rows[0]?.full_name ?? "" };
  }
  const deputy = await pool.query<{ approver_id: string; principal_name: string; deputy_name: string }>(
    `SELECT aa.user_id::text AS approver_id, u.full_name AS principal_name, d.full_name AS deputy_name
       FROM ork_approval_approvers aa
       JOIN user_work_settings ws ON ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $2::uuid
       JOIN users u ON u.id = aa.user_id
       JOIN users d ON d.id = ws.deputy_user_id
      WHERE aa.approval_id = $1 AND aa.decision IS NULL
      LIMIT 1`,
    [approvalId, lkUserId],
  );
  const row = deputy.rows[0];
  if (!row) return null;
  return {
    approverUserId: row.approver_id,
    actorUserId: lkUserId,
    actorLabel: `${row.deputy_name} за ${shortPersonName(row.principal_name)}`,
  };
}

type Ctx = { pool: Pool; actor: OrkActor; req: AccessRequest; res: Response };

function fail(res: Response, status: number, code: string, message: string): void {
  setNoStore(res);
  res.status(status).json(apiError(code, message));
}

function handle(
  fn: (ctx: Ctx) => Promise<unknown>,
  opts: { admin?: boolean; settings?: boolean; approvals?: boolean; profiles?: boolean } = {},
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const pool = getPool();
      const ar = req as AccessRequest;
      const userId = ar.accessContext?.userId ?? ar.authUser?.id;
      if (!pool || !userId) return fail(res, 503, "SERVICE_UNAVAILABLE", "Сервис недоступен.");
      const actor = await loadOrkActor(pool, userId);
      if (!actor || !actor.hasOrkAccess) return fail(res, 403, "FORBIDDEN", "Раздел «Рекламации» вам недоступен.");
      if (opts.admin && !actor.isAdmin && !actor.canConfigure) return fail(res, 403, "FORBIDDEN", "Только для администратора раздела.");
      if (opts.profiles && !actor.canManageExpertProfiles) return fail(res, 403, "FORBIDDEN", "Нет прав на справочник экспертов.");
      if (opts.approvals && !actor.canEditApprovalSettings) return fail(res, 403, "FORBIDDEN", "Нет прав на настройку согласований.");
      if (opts.settings && !actor.canEditTechnicalSettings) return fail(res, 403, "FORBIDDEN", "Только для администратора или директора.");
      try {
        const body = await fn({ pool, actor, req: ar, res });
        if (!res.headersSent) {
          setNoStore(res);
          res.status(200).json(body);
        }
      } catch (error) {
        if (error instanceof OrkValidationError) return fail(res, 422, "VALIDATION_ERROR", error.message);
        if (error instanceof OrkError) return fail(res, error.status, error.code, error.message);
        throw error;
      }
    })().catch(next);
  };
}

function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

async function inboxFor(pool: Pool, actor: OrkActor) {
  const r = await pool.query(
    `SELECT a.id, a.stage, a.question, a.options, a.amount::float8 AS amount, a.due_at, a.created_at, a.priority,
            a.draft_kind, a.draft_text, a.rules_applied, (a.test_mode OR c.test_mode) AS test_mode,
            c.id::text AS claim_id, c.claim_no, c.b24_task_id::text, c.client_name, c.category, c.claim_type,
            c.fields->>'product' AS product,
            aa.reason, a.awaiting_second,
            (SELECT COUNT(*)::int FROM ork_approval_approvers x WHERE x.approval_id=a.id AND x.approver_slot=2) AS has_second,
            (SELECT u.full_name FROM ork_approval_approvers s JOIN users u ON u.id = s.user_id
              WHERE s.approval_id = a.id AND s.approver_slot = 2 AND s.decision IS NULL LIMIT 1) AS second_approver_name,
            (SELECT COUNT(*)::int FROM ork_approval_approvers x WHERE x.approval_id=a.id) AS approvers_total,
            (SELECT COUNT(*)::int FROM ork_approval_approvers x WHERE x.approval_id=a.id AND x.decision='ok') AS approvers_ok
       FROM ork_approval_approvers aa
       JOIN ork_approvals a ON a.id = aa.approval_id
       JOIN ork_claims c ON c.id = a.claim_id
      WHERE aa.decision IS NULL AND a.status = 'pending'
        AND (aa.user_id = $1::uuid OR EXISTS (
          SELECT 1 FROM user_work_settings ws
          WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $1::uuid
        ))
      ORDER BY a.due_at NULLS LAST, a.created_at`,
    [actor.userId],
  );
  return r.rows.map((row) => ({ ...row, stage_name: ORK_STAGES[row.stage as string] ?? row.stage }));
}

export function createOrkLkRouter(): express.Router {
  const router = express.Router();
  router.use((_req: Request, res: Response, next: NextFunction) => {
    if (!loadOrkConfig().enabled) return fail(res, 404, "NOT_FOUND", "Not found");
    next();
  });
  router.use(requireDatabaseReady, requireAuth, attachAccessContext);
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === "GET") return next();
    csrfProtection(req, res, (err?: unknown) => {
      if (err) return next(err);
      blockPreviewWrites(req as AccessRequest, res, next);
    });
  });

  router.get("/me", handle(async ({ pool, actor }) => {
    const settings = await loadOrkSettings(pool);
    const adminNotify = await loadAdminNotifySettings(pool);
    const count = await pool.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM ork_approval_approvers aa JOIN ork_approvals a ON a.id=aa.approval_id
        WHERE aa.decision IS NULL AND a.status='pending'
          AND (aa.user_id=$1::uuid OR EXISTS (
            SELECT 1 FROM user_work_settings ws
            WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $1::uuid
          ))`,
      [actor.userId],
    );
    const p = await pool.query<{ quiet_from: string | null; quiet_to: string | null; email_copy: boolean; max_linked_at: Date | null }>(
      "SELECT quiet_from::text, quiet_to::text, email_copy, max_linked_at FROM ork_profiles WHERE user_id=$1::uuid",
      [actor.userId],
    );
    const config = loadOrkConfig();
    return {
      user: {
        id: actor.userId, fullName: actor.fullName, orkRole: actor.orkRole,
        orkRoleLabel: actor.orkRole ? ORK_ROLE_LABELS[actor.orkRole] : null,
        expertCategories: actor.expertCategories,
        orkRoles: actor.orkRoles,
        expertCategoryLabels: actor.expertCategories.map((c) => ORK_EXPERT_CATEGORY_LABELS[c as keyof typeof ORK_EXPERT_CATEGORY_LABELS] ?? c),
        factoryCoordinator: actor.factoryCoordinator,
        isAdmin: actor.isAdmin, canConfigure: actor.canConfigure,
        canManageExpertProfiles: actor.canManageExpertProfiles,
        canEditApprovalSettings: actor.canEditApprovalSettings,
        canEditTechnicalSettings: actor.canEditTechnicalSettings,
        b24UserId: actor.b24UserId, scope: actor.scope,
        receivesAdminCopies: adminNotify.userId === actor.userId,
      },
      menu: {
        approvals: actor.hasOrkAccess,
        claims:
          actor.scope === "all"
          || actor.scope === "factory"
          || actor.scope === "expert"
          || actor.scope === "combined"
          || ["manager", "regional_manager", "rop"].includes(actor.lkRole),
        agents: actor.scope === "all" || actor.canConfigure,
        settings: actor.canEditApprovalSettings,
        profiles: actor.canManageExpertProfiles,
        profile: true,
      },
      messengerDeliveryEnabled: config.messengerDeliveryEnabled,
      notifications: { quietFrom: p.rows[0]?.quiet_from ?? null, quietTo: p.rows[0]?.quiet_to ?? null, emailCopy: p.rows[0]?.email_copy ?? false },
      pendingCount: count.rows[0]?.n ?? 0,
      settings: { globalTestMode: settings.globalTestMode, thresholdRub: settings.thresholdRub },
    };
  }));

  router.get("/inbox", handle(async ({ pool, actor }) => ({ items: await inboxFor(pool, actor) })));

  router.get("/approvals", handle(async ({ pool, actor, req }) => {
    const tab = typeof req.query.tab === "string" ? req.query.tab : "waiting_me";
    if (tab === "waiting_second") {
      const r = await pool.query(
        `SELECT a.id, a.stage, a.question, a.amount::float8 AS amount, a.due_at, c.claim_no, c.id::text AS claim_id
           FROM ork_approvals a
           JOIN ork_claims c ON c.id = a.claim_id
          WHERE a.status = 'pending' AND a.awaiting_second
            AND EXISTS (
              SELECT 1 FROM ork_approval_approvers aa
              WHERE aa.approval_id = a.id AND aa.user_id = $1::uuid AND aa.decision IS NOT NULL
            )
          ORDER BY a.due_at NULLS LAST`,
        [actor.userId],
      );
      return { items: r.rows };
    }
    if (tab === "copies") {
      const admin = await loadAdminNotifySettings(pool);
      if (!admin.userId || actor.userId !== admin.userId) {
        throw new OrkError(403, "FORBIDDEN", "Копии доступны только выбранному администратору.");
      }
      const r = await pool.query(
        `SELECT id::text, kind, approval_id, claim_id::text, summary, created_at
           FROM ork_admin_copy_inbox WHERE user_id=$1::uuid ORDER BY created_at DESC LIMIT 200`,
        [actor.userId],
      );
      return { items: r.rows };
    }
    if (tab === "decided_today") {
      const r = await pool.query(
        `SELECT a.id, a.stage, a.question, a.decision, a.decided_at, c.claim_no, c.id::text AS claim_id
           FROM ork_approval_approvers aa
           JOIN ork_approvals a ON a.id = aa.approval_id
           JOIN ork_claims c ON c.id = a.claim_id
          WHERE aa.user_id = $1::uuid AND a.status = 'decided'
            AND aa.decided_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow'
          ORDER BY a.decided_at DESC`,
        [actor.userId],
      );
      return { items: r.rows };
    }
    const items = await inboxFor(pool, actor);
    const reminders = await pool.query(
      `SELECT id::text, approval_id, claim_id::text, reminder_type, summary, created_at
         FROM ork_approver_reminder_inbox
        WHERE user_id = $1::uuid
        ORDER BY created_at DESC LIMIT 40`,
      [actor.userId],
    );
    return { items, reminders: reminders.rows };
  }));

  router.get("/agents", handle(async ({ pool }) => {
    const settings = await loadOrkSettings(pool);
    const openClaimsCount = await countOpenOrkClaims(pool);
    const link = await loadAgentLinkStatus(pool);
    if (settings.executor === "cowork") {
      return { executor: settings.executor, openClaimsCount, items: [], link };
    }
    const r = await pool.query(
      `SELECT code, title, responsibility, active, sort_order, last_seen_at
         FROM ork_agents WHERE section = 'ork' ORDER BY sort_order, code`,
    );
    const claims = await pool.query<{ code: string; claim_id: string; claim_no: string }>(
      `SELECT current_agent_code AS code, id::text AS claim_id, claim_no
         FROM ork_claims WHERE closed_at IS NULL AND current_agent_code IS NOT NULL`,
    );
    const byAgent = new Map<string, Array<{ claim_id: string; claim_no: string }>>();
    for (const row of claims.rows) {
      if (!byAgent.has(row.code)) byAgent.set(row.code, []);
      byAgent.get(row.code)!.push({ claim_id: row.claim_id, claim_no: row.claim_no });
    }
    const items = r.rows.map((agent) => {
      const agentClaims = byAgent.get(agent.code) ?? [];
      let state: keyof typeof ORK_AGENT_STATE_LABELS = "works";
      if (!link.healthy) state = "no_link";
      else if (!agentClaims.length) state = "idle";
      return {
        ...agent,
        claims: agentClaims,
        state,
        state_label: ORK_AGENT_STATE_LABELS[state] ?? "Работает",
        claims_count: agentClaims.length,
        link_line: formatAgentLinkLine(link, agent.last_seen_at as Date | null),
      };
    }).filter((a) => a.active || a.claims.length);
    return { executor: settings.executor, openClaimsCount, items, link };
  }));

  router.get("/agent-link", handle(async ({ pool }) => loadAgentLinkStatus(pool)));

  router.post("/agent-link/retry", handle(async ({ pool, actor }) => {
    const settings = await loadOrkSettings(pool);
    if (settings.executor === "cowork") {
      throw new OrkError(409, "EXECUTOR_INACTIVE", "Повторная доставка агентам недоступна: работает Cowork.");
    }
    const r = await pool.query<{ id: string }>(
      `UPDATE ork_agent_webhook_outbox SET status='pending', attempts=0, next_attempt_at=NOW(), locked_until=NULL, updated_at=NOW()
        WHERE status='failed' RETURNING id::text`,
    );
    if (!r.rowCount) throw new OrkError(409, "NOT_FAILED", "Нет недоставленных событий.");
    await writeOrkAudit(pool, { channel: "lk", action: "agent_link.retry", actorUserId: actor.userId });
    return loadAgentLinkStatus(pool);
  }));

  router.get("/settings/approvals", handle(async ({ pool }) => listApprovalSettings(pool), { approvals: true }));

  router.get("/settings/approver-options", handle(async ({ pool }) => listApproverOptions(pool), { approvals: true }));

  router.put("/settings/approvals/:actionCode", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const kind = body.approver_kind ?? body.approverKind;
    if (kind !== "none" && kind !== "user" && kind !== "role") {
      throw new OrkValidationError("Укажите тип согласующего: без подтверждения, сотрудник или должность.");
    }
    const payload = {
      approverKind: kind as "none" | "user" | "role",
      approverUserId: typeof body.approver_user_id === "string" ? body.approver_user_id : null,
      approverRole: typeof body.approver_role === "string" ? body.approver_role : null,
    };
    await updateApprovalRule(pool, actor.userId, String(req.params.actionCode), payload);
    return { ok: true };
  }, { approvals: true }));

  router.put("/settings/approvals-second", handle(async ({ pool, actor, req }) => {
    await updateSecondRule(pool, actor.userId, (req.body ?? {}) as Record<string, unknown>);
    return { ok: true };
  }, { approvals: true }));

  router.put("/settings/admin-notify", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    await updateAdminNotifySettings(pool, actor.userId, {
      admin_notify_copy: typeof body.admin_notify_copy === "boolean" ? body.admin_notify_copy : undefined,
      admin_notify_user_id: body.admin_notify_user_id === null ? null : (typeof body.admin_notify_user_id === "string" ? body.admin_notify_user_id : undefined),
    });
    return { ok: true };
  }, { settings: true }));

  router.get("/settings/webhook-deliveries", handle(async ({ pool, req }) => {
    const event = typeof req.query.event === "string" && req.query.event.trim() ? req.query.event.trim() : null;
    return { items: await listWebhookDeliveries(pool, event) };
  }, { settings: true }));

  router.post("/settings/webhook-test", handle(async ({ pool, actor }) => {
    if (!actor.isAdmin && actor.lkRole !== "admin") throw new OrkError(403, "FORBIDDEN", "Только администратор ЛК.");
    const outboxId = await enqueueAgentEvent(pool, buildDeliveryId("ping", actor.userId, Date.now()), "ping", {
      event: "ping",
      test_mode: true,
      created_at: new Date().toISOString(),
    });
    if (outboxId) await attemptAgentDelivery(pool, outboxId);
    return { ok: true, outbox_id: outboxId };
  }, { settings: true }));

  router.get("/settings/approvals-audit", handle(async ({ pool }) => {
    const r = await pool.query(
      `SELECT a.id::text, a.target, a.before, a.after, a.created_at, u.full_name AS actor_name
         FROM ork_approval_rule_audit a JOIN users u ON u.id = a.actor_user_id
        ORDER BY a.created_at DESC LIMIT 80`,
    );
    return { items: r.rows };
  }, { approvals: true }));

  router.get("/claims", handle(async ({ pool, actor, req }) => {
    if (actor.orkRole === "client_manager" && actor.scope === "none") {
      throw new OrkError(403, "FORBIDDEN", "Список рекламаций недоступен для вашей роли.");
    }
    const tab = typeof req.query.tab === "string" ? req.query.tab : "all";
    const qRaw = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const scope = await buildClaimVisibilitySql(pool, actor, 1);
    const params = [...scope.params];
    const filters = [`(${scope.sql})`];
    let n = params.length + 1;
    if (qRaw) {
      filters.push(`(c.claim_no ILIKE $${n} OR c.client_name ILIKE $${n})`);
      params.push(`%${qRaw.replace(/%/g, "")}%`);
      n += 1;
    }
    params.push(actor.userId);
    const userP = params.length;
    if (tab === "waiting_me") {
      filters.push(`EXISTS (
        SELECT 1 FROM ork_approvals a JOIN ork_approval_approvers aa ON aa.approval_id = a.id
        WHERE a.claim_id = c.id AND a.status = 'pending' AND aa.decision IS NULL AND aa.closed_without_decision = FALSE
          AND (aa.user_id = $${userP}::uuid OR EXISTS (
            SELECT 1 FROM user_work_settings ws
            WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $${userP}::uuid
          ))
      )`);
    } else if (tab === "overdue") {
      filters.push(`c.closed_at IS NULL AND (
        CASE
          WHEN c.stage LIKE 'F%' THEN NULLIF(c.sla->>'factory_due', '')::timestamptz
          WHEN c.stage LIKE 'M%' THEN NULLIF(c.sla->>'materials_due', '')::timestamptz
          WHEN c.stage IN ('P4', 'P5', 'P6', 'P7') THEN NULLIF(c.sla->>'decision_due', '')::timestamptz
          ELSE NULLIF(c.sla->>'client_reply_due', '')::timestamptz
        END < NOW()
      )`);
    }
    const slaSettings = await loadOrkSettings(pool);
    const slaNorms = slaNormsFromSettings(slaSettings);
    const catalogRes = await pool.query<{ code: string; title: string; responsibility: string }>(
      `SELECT code, title, responsibility FROM ork_agents WHERE section = 'ork' AND active ORDER BY sort_order, code`,
    );
    const stageAgents = catalogRes.rows;
    const r = await pool.query(
      `SELECT c.id::text, c.claim_no, c.b24_task_id::text, c.b24_url, c.client_name, c.manager_name, c.stage, c.category,
              c.claim_type, c.fields->>'product' AS product, c.amount_estimate::float8 AS amount_estimate, c.test_mode,
              c.current_agent_code, c.agent_status, c.agent_status_label, c.client_is_top, c.client_is_key, c.appeal_created_at,
              c.sla, c.created_at, c.updated_at, c.closed_at,
              EXISTS (
                SELECT 1 FROM ork_approvals a JOIN ork_approval_approvers aa ON aa.approval_id = a.id
                WHERE a.claim_id = c.id AND a.status = 'pending' AND aa.decision IS NULL AND aa.closed_without_decision = FALSE
                  AND (aa.user_id = $${userP}::uuid OR EXISTS (
                    SELECT 1 FROM user_work_settings ws
                    WHERE ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $${userP}::uuid
                  ))
              ) AS waiting_me,
              EXISTS (
                SELECT 1 FROM ork_approvals a
                JOIN ork_approval_approvers aa ON aa.approval_id = a.id AND aa.user_id = $${userP}::uuid
                WHERE a.claim_id = c.id AND a.status = 'pending' AND a.awaiting_second = TRUE AND aa.decision IS NOT NULL
              ) AS waiting_second,
              NULLIF(TRIM(ag.title), '') AS stage_agent_title
         FROM ork_claims c
         LEFT JOIN ork_agents ag ON ag.code = c.current_agent_code AND ag.section = 'ork'
        WHERE ${filters.join(" AND ")}
        ORDER BY c.updated_at DESC LIMIT 200`,
      params,
    );
    return {
      items: r.rows.map((row) => {
        const stageName = row.stage ? ORK_STAGES[row.stage as string] ?? row.stage : "";
        const cat = row.category ? ORK_CATEGORIES[row.category as string] ?? row.category : "";
        const typ = row.claim_type ? ORK_TYPES[row.claim_type as string] ?? row.claim_type : "";
        const idx = ORK_CLAIM_UI_STAGES.indexOf(row.stage as typeof ORK_CLAIM_UI_STAGES[number]);
        const slaComputed = computeClaimSla({
          stage: row.stage as string | null,
          sla: row.sla,
          closedAt: row.closed_at as Date | null,
          norms: slaNorms,
        });
        const overdue = slaComputed.sla === "overdue";
        let listStatus = "В работе";
        if (row.waiting_me) listStatus = "Ждёт вас";
        else if (row.waiting_second) listStatus = "Ждёт второго";
        else if (overdue && !row.closed_at) listStatus = "Просрочена";
        const stageAgentCode = row.current_agent_code as string | null;
        let stageAgentTitle = (row.stage_agent_title as string | null) ?? null;
        if (!stageAgentTitle) {
          stageAgentTitle = stageAgentTitleFromCatalog(row.stage as string | null, stageAgents);
        }
        return {
          ...row,
          stage_name: stageName,
          category_label: cat,
          type_label: typ,
          stage_index: idx,
          stage_agent_code: stageAgentCode,
          stage_agent_title: stageAgentTitle,
          agent_title: stageAgentTitle,
          list_status: listStatus || "В работе",
          overdue: Boolean(overdue && !row.closed_at),
          sla_targets: row.sla,
          sla: slaComputed.sla,
          sla_due_at: slaComputed.sla_due_at,
        };
      }),
    };
  }));

  router.get("/claims/:id", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const r = await pool.query(
      `SELECT c.id::text, c.b24_task_id::text, c.claim_no, c.b24_url, c.appeal_created_at, c.client_name, c.client_inn,
              c.client_phone, c.client_is_top, c.client_is_key, c.manager_name, c.manager_b24_id::text, c.lk_client_guid::text,
              c.fields, c.category, c.claim_type, c.stage, c.sla, c.amount_estimate::float8 AS amount_estimate, c.repeat_of::text[],
              c.agent_blocks, c.drafts, c.test_mode, c.closed_at, c.created_at, c.updated_at,
              c.current_agent_code, c.agent_status, c.agent_status_label,
              c.srv_contractor_id::text, c.srv_contractor_name, c.srv_act_reference, c.srv_act_status,
              c.srv_contractor_responsibility, c.srv_recommendation,
              c.responsible_user_id::text, ru.full_name AS responsible_full_name, c.draft_decisions
         FROM ork_claims c
         LEFT JOIN users ru ON ru.id = c.responsible_user_id
        WHERE c.id=$1::uuid`,
      [id],
    );
    const claim = r.rows[0];
  if (!claim || !(await canViewClaim(pool, actor, claim))) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!canSeeClientContacts(actor)) {
      claim.client_inn = "";
      claim.client_phone = "";
    }
    const settings = await loadOrkSettings(pool);
    const slaNorms = slaNormsFromSettings(settings);
    const claimSla = computeClaimSla({
      stage: claim.stage as string | null,
      sla: claim.sla,
      closedAt: claim.closed_at as Date | null,
      norms: slaNorms,
    });
    const approvals = await pool.query(
      `SELECT a.id, a.stage, a.question, a.options, a.amount::float8 AS amount, a.draft_kind, a.draft_text, a.due_at,
              a.status, a.decision, a.decided_at, a.created_at, a.rules_applied,
              COALESCE((SELECT json_agg(json_build_object('userId', aa.user_id, 'name', u.full_name, 'role', aa.ork_role,
                  'reason', aa.reason, 'decision', aa.decision, 'comment', aa.comment, 'channel', aa.channel,
                  'decidedAt', aa.decided_at, 'maxDelivery', aa.max_delivery_status) ORDER BY aa.created_at)
                 FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id WHERE aa.approval_id=a.id), '[]'::json) AS approvers
         FROM ork_approvals a WHERE a.claim_id=$1::uuid ORDER BY a.created_at DESC`,
      [id],
    );
    const events = await pool.query(
      `SELECT id::text, kind, text, approval_id, actor_label, payload, agent_code, created_at FROM ork_claim_events
        WHERE claim_id=$1::uuid ORDER BY created_at DESC, id DESC LIMIT 300`,
      [id],
    );
    await writeOrkAudit(pool, { channel: "lk", action: "claim.view", actorUserId: actor.userId, target: id });
    const uiStages = ORK_CLAIM_UI_STAGES.map((code) => ({ code, name: ORK_STAGES[code] ?? code }));
    const stageIdx = ORK_CLAIM_UI_STAGES.indexOf(claim.stage as typeof ORK_CLAIM_UI_STAGES[number]);
    const catalogRes = await pool.query<{ code: string; title: string; responsibility: string }>(
      `SELECT code, title, responsibility FROM ork_agents WHERE section = 'ork' AND active ORDER BY sort_order, code`,
    );
    let agentTitle: string | null = null;
    const agentCode = String(claim.current_agent_code ?? "").trim() || null;
    if (agentCode) {
      const dbTitle =
        (await pool.query<{ title: string }>("SELECT title FROM ork_agents WHERE code=$1", [agentCode])).rows[0]?.title ?? null;
      const catalogTitle = catalogRes.rows.find((r) => r.code === agentCode)?.title ?? null;
      agentTitle =
        dbTitle && dbTitle.trim() && dbTitle.trim() !== agentCode
          ? dbTitle.trim()
          : catalogTitle && catalogTitle.trim() !== agentCode
            ? catalogTitle.trim()
            : dbTitle?.trim() || catalogTitle?.trim() || null;
    }
    if (!agentTitle) {
      agentTitle = stageAgentTitleFromCatalog(claim.stage as string | null, catalogRes.rows);
    }
    const approvalRows = approvals.rows.map((a) => ({
      ...a,
      mine: (a.approvers as Array<{ userId: string; decision: string | null }>).some((x) => x.userId === actor.userId && !x.decision) && a.status === "pending",
    }));
    const pendingMine = approvalRows.some((a) => a.mine);
    const teamView = hasOrkClaimTeamView(actor);
    let cardMode: "full" | "manager_only" | "approver" = "full";
    if (!teamView) cardMode = pendingMine ? "approver" : "manager_only";

    let managerView = {
      badge: claim.closed_at ? "Закрыта" : "На рассмотрении",
      text: claim.closed_at
        ? "Рекламация закрыта."
        : "Решение по рекламации готовится. Результат сообщим после проверки.",
      sales_action: "Действий не требуется",
    };
    const b24 = loadBitrix24Config();
    if (b24.ok && claim.b24_task_id) {
      const pub = await findActiveSummaryPublicationMeta(b24.config.portalId, String(claim.b24_task_id), pool);
      const brief = pub?.briefText?.trim();
      if (brief) {
        managerView = { badge: "Опубликовано", text: brief, sales_action: managerView.sales_action };
      }
    }

    if (cardMode === "manager_only") {
      return {
        card_mode: cardMode,
        claim: {
          id: claim.id,
          claim_no: claim.claim_no,
          client_name: claim.client_name,
          manager_name: claim.manager_name,
          category_label: claim.category ? ORK_CATEGORIES[claim.category as string] ?? claim.category : null,
          type_label: claim.claim_type ? ORK_TYPES[claim.claim_type as string] ?? claim.claim_type : null,
          amount_estimate: claim.amount_estimate,
          fields: claim.fields,
          appeal_created_at: claim.appeal_created_at,
          b24_url: claim.b24_url,
        },
        manager_view: managerView,
        approvals: [],
        events: [],
        stages: [],
        canComment: false,
      };
    }

    const paymentHint = srvPaymentHint({
      category: claim.category as string | null,
      closed_at: claim.closed_at as Date | null,
      srv_act_status: String(claim.srv_act_status ?? "not_received"),
      srv_contractor_responsibility: String(claim.srv_contractor_responsibility ?? "investigating"),
    });
    const stageHistory = buildClaimStageHistory(
      events.rows as Array<{ kind: string; payload: unknown; agent_code: string | null; created_at: Date }>,
      catalogRes.rows,
    );
    const stageScale = buildClaimStageScale({
      currentStage: claim.stage as string | null,
      claimType: claim.claim_type as string | null,
      history: stageHistory,
    });
    const repeatOf = Array.isArray(claim.repeat_of) ? (claim.repeat_of as string[]) : [];
    const mediaCount = Array.isArray((claim.fields as { media?: unknown })?.media)
      ? ((claim.fields as { media: unknown[] }).media.length)
      : 0;
    const enrichTeam = cardMode === "full";
    const openExpertRequest = enrichTeam ? await loadOpenExpertRequest(pool, id) : null;
    const expertEngaged = enrichTeam ? await isClaimProjectExpertEngaged(pool, id) : false;
    const claimBadges = enrichTeam
      ? {
          top: Boolean(claim.client_is_top),
          key: Boolean(claim.client_is_key),
          repeat: repeatOf.length > 0,
          expert: expertEngaged || Boolean(openExpertRequest),
        }
      : null;
    const similarCases = enrichTeam
      ? await loadSimilarClaimCases(pool, actor, {
          claimId: id,
          lkClientGuid: claim.lk_client_guid as string | null,
          repeatOf,
        })
      : [];
    const waitingOn = buildClaimWaitingOn({
      closedAt: claim.closed_at as Date | null,
      agentTitle: agentTitle,
      slaDueAt: claimSla.sla_due_at,
      approvals: approvalRows.map((a) => ({
        status: String(a.status),
        due_at: a.due_at as Date | null,
        approvers: (a.approvers as Array<{ name: string; decision: string | null }>) ?? [],
      })),
    });
    const norms = slaNormsFromSettings(settings);
    const canEditActions = canEditOrkClaimSettings(actor);
    const isExpertViewer = actorIsProjectExpert(actor.orkRoles);
    const enrichedDrafts = enrichTeam
      ? enrichClaimDrafts(
          (claim.drafts as Array<{ kind: string; text: string }>) || [],
          (claim.draft_decisions as Record<string, { status: string; final_text?: string }>) || {},
          approvalRows.map((a) => ({
            id: String(a.id),
            draft_kind: a.draft_kind as string | null,
            status: String(a.status),
            draft_text: a.draft_text as string | null,
            approvers: (a.approvers as Array<{ decision: string | null }>) ?? [],
          })),
        )
      : [];
    const pendingDraft = enrichTeam && canEditActions ? firstDraftNeedingAction(enrichedDrafts) : null;
    let teamAssignees: Array<{ user_id: string; full_name: string; ork_role: string | null }> = [];
    let projectExperts: Array<{ user_id: string; full_name: string; expert_categories: string[]; factory_coordinator: boolean; label: string }> = [];
    let approvalStages: Array<{ action_code: string; stage_code: string | null; title: string }> = [];
    if (enrichTeam && canEditActions) {
      teamAssignees = await listOrkTeamAssignees(pool);
      const experts = await listActiveProjectExperts(pool);
      const claimBrief = {
        category: claim.category as string | null,
        stage: claim.stage as string | null,
        agent_blocks: claim.agent_blocks,
      };
      const filtered = experts.filter((e) => expertWantsClaim(e, claimBrief));
      const expertUsers = filtered.length
        ? await pool.query<{ id: string; full_name: string }>(
            `SELECT id::text, full_name FROM users WHERE id = ANY($1::uuid[])`,
            [filtered.map((e) => e.user_id)],
          )
        : { rows: [] as Array<{ id: string; full_name: string }> };
      const names = new Map(expertUsers.rows.map((r) => [r.id, r.full_name]));
      projectExperts = filtered
        .sort((a, b) => {
          const aMatch = (a.expert_categories || []).includes(String(claim.category || ""));
          const bMatch = (b.expert_categories || []).includes(String(claim.category || ""));
          if (aMatch !== bMatch) return aMatch ? -1 : 1;
          return (names.get(a.user_id) ?? "").localeCompare(names.get(b.user_id) ?? "", "ru");
        })
        .map((e) => {
          const cats = (e.expert_categories || [])
            .map((c) => ORK_EXPERT_CATEGORY_LABELS[c as keyof typeof ORK_EXPERT_CATEGORY_LABELS] ?? c)
            .join(", ");
          const suffix = e.factory_coordinator ? ", фабрика" : "";
          return {
            user_id: e.user_id,
            full_name: names.get(e.user_id) ?? "",
            expert_categories: e.expert_categories,
            factory_coordinator: e.factory_coordinator,
            label: `${names.get(e.user_id) ?? ""} · ${cats}${suffix}`,
          };
        });
      const stagesRes = await pool.query<{ action_code: string; stage_code: string | null; title: string }>(
        `SELECT a.code AS action_code, a.stage_code, a.title
           FROM ork_approval_actions a
           JOIN ork_approval_rules r ON r.action_code = a.code
          WHERE a.section = 'ork' AND a.requires_approval AND r.approver_kind <> 'none'
          ORDER BY a.sort_order`,
      );
      approvalStages = stagesRes.rows;
    }
    const responsibleUserId = claim.responsible_user_id as string | null;
    const responsibleDisplay = responsibleUserId
      ? shortPersonName(String(claim.responsible_full_name ?? ""))
      : null;
    return {
      card_mode: cardMode,
      payment_hint: paymentHint,
      payment_hint_text: paymentHint ? "Не оплачивать подрядчику до решения по претензии" : null,
      claim: {
        ...claim,
        sla_targets: claim.sla,
        sla: claimSla.sla,
        sla_due_at: claimSla.sla_due_at,
        sla_kind: claimSla.sla_kind,
        stage_name: claim.stage ? ORK_STAGES[claim.stage as string] ?? claim.stage : null,
        effective_test_mode: claim.test_mode || settings.globalTestMode,
        stage_index: stageIdx,
        agent_title: agentTitle ?? null,
        responsible_user_id: responsibleUserId,
        responsible_name: responsibleDisplay ?? (agentTitle ? shortPersonName(agentTitle) : null),
        category_label: claim.category ? ORK_CATEGORIES[claim.category as string] ?? claim.category : null,
        type_label: claim.claim_type ? ORK_TYPES[claim.claim_type as string] ?? claim.claim_type : null,
        decision_amount:
          typeof (claim.fields as { decision_amount?: unknown })?.decision_amount === "number"
            ? (claim.fields as { decision_amount: number }).decision_amount
            : null,
        media_count: mediaCount,
        srv: claim.category === "SRV" ? {
          contractor_id: claim.srv_contractor_id,
          contractor_name: claim.srv_contractor_name,
          act_reference: claim.srv_act_reference,
          act_status: claim.srv_act_status,
          contractor_responsibility: claim.srv_contractor_responsibility,
          recommendation: claim.srv_recommendation || null,
        } : null,
      },
      claim_badges: claimBadges,
      stage_history: enrichTeam ? stageHistory : [],
      stage_scale: enrichTeam ? stageScale : [],
      waiting_on: waitingOn,
      similar_cases: similarCases,
      sla_norms: enrichTeam ? norms : null,
      agents_catalog: enrichTeam ? catalogRes.rows.map((r) => ({ code: r.code, title: r.title })) : [],
      canEditSrv: canEditOrkClaimSettings(actor),
      canEditClaimActions: canEditActions,
      isExpertViewer,
      team_assignees: teamAssignees,
      project_experts: projectExperts,
      approval_stages: approvalStages,
      open_expert_request: openExpertRequest
        ? {
            id: openExpertRequest.id,
            expert_user_id: openExpertRequest.expert_user_id,
            expert_name: openExpertRequest.expert_name,
            expert_categories: openExpertRequest.expert_categories,
            factory_coordinator: openExpertRequest.factory_coordinator,
            question_text: openExpertRequest.question_text,
            requested_at: openExpertRequest.requested_at,
          }
        : null,
      enriched_drafts: enrichedDrafts,
      pending_draft_action: pendingDraft,
      stages: uiStages,
      manager_view: managerView,
      approvals: approvalRows,
      events: events.rows,
      canComment: teamView || pendingMine || Boolean(openExpertRequest && openExpertRequest.expert_user_id === actor.userId),
    };
  }));

  router.patch("/claims/:id", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!canEditOrkClaimSettings(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Изменять карточку могут только координаторы ОРК.");
    }
    const prior = await pool.query<{ stage: string | null; amount_estimate: string | null; fields: Record<string, unknown> }>(
      "SELECT stage, amount_estimate::text, fields FROM ork_claims WHERE id=$1::uuid",
      [id],
    );
    if (!prior.rows[0]) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const changes: Array<{ field: "stage" | "amount_estimate" | "decision_label"; before: unknown; after: unknown }> = [];
    if (body.stage !== undefined) {
      if (typeof body.stage !== "string" || !body.stage.trim()) throw new OrkValidationError("stage: код этапа.");
      changes.push({ field: "stage", before: prior.rows[0].stage, after: body.stage.trim() });
    }
    if (body.amount_estimate !== undefined) {
      const amt = Number(body.amount_estimate);
      if (!Number.isFinite(amt) || amt < 0) throw new OrkValidationError("amount_estimate: неотрицательное число.");
      changes.push({ field: "amount_estimate", before: prior.rows[0].amount_estimate ? Number(prior.rows[0].amount_estimate) : null, after: amt });
    }
    if (body.decision_label !== undefined) {
      const label = parseText(body.decision_label, "decision_label", 500, false);
      changes.push({
        field: "decision_label",
        before: typeof prior.rows[0].fields?.decision_label === "string" ? prior.rows[0].fields.decision_label : null,
        after: label,
      });
    }
    const workComment = body.work_comment === undefined || body.work_comment === null
      ? null
      : parseText(body.work_comment, "work_comment", 4000, false);
    const r = await patchClaimByHuman(pool, id, actor.userId, actor.fullName, changes, workComment);
    if (r.unchangedStage) {
      return { ok: true, message: r.message ?? "Этап не изменился", outbox_id: null };
    }
    await writeOrkAudit(pool, { channel: "lk", action: "claim.human_patch", actorUserId: actor.userId, target: id });
    return { ok: true, message: r.message ?? null, outbox_id: r.outboxId };
  }));

  router.patch("/claims/:id/assign", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!canEditOrkClaimSettings(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Изменять карточку могут только координаторы ОРК.");
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
    if (!isUuid(userId)) throw new OrkValidationError("user_id: идентификатор сотрудника.");
    const r = await assignClaimResponsible(pool, id, actor.userId, actor.fullName, userId);
    await writeOrkAudit(pool, { channel: "lk", action: "claim.assign", actorUserId: actor.userId, target: id });
    return { ok: true, message: r.message, outbox_id: r.outboxId };
  }));

  router.post("/claims/:id/approval-requests", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!canEditOrkClaimSettings(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Изменять карточку могут только координаторы ОРК.");
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stage = typeof body.stage === "string" ? body.stage.trim() : "";
    if (!stage) throw new OrkValidationError("stage: код этапа.");
    const approverUserId = typeof body.approver_user_id === "string" && isUuid(body.approver_user_id.trim())
      ? body.approver_user_id.trim()
      : null;
    const question = body.question === undefined || body.question === null
      ? ""
      : parseText(body.question, "question", 2000, false);
    const r = await requestApprovalByHuman(pool, id, actor.userId, actor.fullName, { stage, approverUserId, question });
    await writeOrkAudit(pool, { channel: "lk", action: "claim.approval_request", actorUserId: actor.userId, target: id });
    return { ok: true, message: r.message, approval_id: r.approvalId, outbox_id: r.outboxId };
  }));

  router.post("/claims/:id/expert-requests", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!canEditOrkClaimSettings(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Изменять карточку могут только координаторы ОРК.");
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const expertUserId = typeof body.expert_user_id === "string" ? body.expert_user_id.trim() : "";
    if (!isUuid(expertUserId)) throw new OrkValidationError("expert_user_id: идентификатор эксперта.");
    const question = body.question === undefined || body.question === null
      ? ""
      : parseText(body.question, "question", 4000, false);
    const r = await requestClaimExpert(pool, id, actor.userId, actor.fullName, expertUserId, question);
    await writeOrkAudit(pool, { channel: "lk", action: "claim.expert_request", actorUserId: actor.userId, target: id });
    return { ok: true, message: r.message, outbox_id: r.outboxId };
  }));

  router.post("/claims/:id/drafts/:kind/decision", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    const kind = String(req.params.kind || "").trim();
    if (!isUuid(id) || !kind) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!canEditOrkClaimSettings(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Изменять карточку могут только координаторы ОРК.");
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const decision = body.decision;
    if (decision !== "agreed" && decision !== "edited") throw new OrkValidationError("decision: agreed | edited.");
    const editedText = body.text === undefined || body.text === null ? null : parseText(body.text, "text", 20000, false);
    const r = await decideUnlinkedDraft(pool, id, kind, actor.userId, actor.fullName, decision, editedText);
    await writeOrkAudit(pool, { channel: "lk", action: "claim.draft_decision", actorUserId: actor.userId, target: id });
    return { ok: true, message: r.message, outbox_id: r.outboxId };
  }));

  router.post("/claims/:id/comments", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const row = await pool.query<{ lk_client_guid: string | null; manager_b24_id: string | null }>(
      "SELECT lk_client_guid::text, manager_b24_id::text FROM ork_claims WHERE id=$1::uuid",
      [id],
    );
    if (!row.rows[0] || !(await canViewClaim(pool, actor, { id, ...row.rows[0] }))) {
      throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = parseText(body.text, "text", 4000);
    const category = typeof body.category === "string" ? body.category : null;
    const expertReply = body.expert_reply === true;
    const r = await addClaimComment(pool, id, actor.userId, text, category, expertReply);
    await writeOrkAudit(pool, { channel: "lk", action: "claim.comment", actorUserId: actor.userId, target: id });
    return { eventId: r.eventId, open_timeline_comments: true };
  }));

  router.post("/approvals/:id/decision", handle(async ({ pool, actor, req, res }) => {
    const id = String(req.params.id);
    if (!/^apr_[A-Za-z0-9]{8,40}$/.test(id)) throw new OrkError(404, "NOT_FOUND", "Запрос не найден.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const decision = body.decision;
    if (decision !== "ok" && decision !== "no" && decision !== "edit") throw new OrkValidationError("decision: ok | no | edit.");
    const comment = parseText(body.comment, "comment", 4000, decision === "edit");
    const edited = body.edited_draft_text === undefined || body.edited_draft_text === null
      ? null : parseText(body.edited_draft_text, "edited_draft_text", 20000, false);
    const resolved = await resolveApprovalActor(pool, id, actor.userId);
    if (!resolved) throw new OrkError(404, "NOT_FOUND", "Запрос не найден.");
    const result = await recordDecision(pool, {
      approvalId: id,
      userId: resolved.approverUserId,
      actingUserId: resolved.actorUserId,
      actorLabel: resolved.actorLabel,
      decision,
      comment,
      editedDraftText: edited,
      channel: "lk",
    });
    if (result.kind === "not_found" || result.kind === "not_approver") throw new OrkError(404, "NOT_FOUND", "Запрос не найден.");
    if (result.kind === "already_decided" || result.kind === "closed") {
      fail(res, 409, "ALREADY_DECIDED", "Решение по этому запросу уже принято.");
      return null;
    }
    return { result: result.kind };
  }));

  router.patch("/profile/notifications", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const time = (v: unknown, f: string): string | null => {
      if (v === null || v === undefined || v === "") return null;
      if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new OrkValidationError(`${f}: формат ЧЧ:ММ.`);
      return v;
    };
    if (body.email_copy !== undefined && typeof body.email_copy !== "boolean") throw new OrkValidationError("email_copy: true/false.");
    const r = await pool.query(
      `UPDATE ork_profiles SET quiet_from=$2::time, quiet_to=$3::time, email_copy=COALESCE($4, email_copy), updated_at=NOW()
        WHERE user_id=$1::uuid RETURNING 1`,
      [actor.userId, time(body.quiet_from, "quiet_from"), time(body.quiet_to, "quiet_to"), body.email_copy ?? null],
    );
    if (!r.rowCount) {
      await pool.query("INSERT INTO ork_profiles (user_id, active) VALUES ($1::uuid, TRUE) ON CONFLICT DO NOTHING", [actor.userId]);
    }
    return { ok: true };
  }));

  /* ------------------------------------------------------------- admin */

  router.get("/admin/profiles", handle(async ({ pool, req }) => {
    const missingOnly = req.query.missing_b24 === "1" || req.query.missing_b24 === "true";
    const r = await pool.query(
      `SELECT p.user_id::text, u.full_name, u.email, p.ork_role, p.ork_roles,
              u.b24_user_id::text AS user_b24_user_id,
              p.b24_user_id::text AS ork_b24_user_id,
              (u.b24_user_id IS NULL AND p.b24_user_id IS NULL) AS missing_b24,
              (p.max_user_id IS NOT NULL) AS max_linked, p.active,
              p.expert_categories AS categories, p.factory_coordinator
         FROM ork_profiles p JOIN users u ON u.id=p.user_id
        WHERE ($1::boolean IS NOT TRUE OR (u.b24_user_id IS NULL AND p.b24_user_id IS NULL))
        ORDER BY u.full_name`,
      [missingOnly],
    );
    return {
      items: r.rows.map((row) => ({
        ...row,
        roles: row.ork_roles?.length ? row.ork_roles : (row.ork_role ? [row.ork_role] : []),
      })),
      roles: ORK_ROLES.map((code) => ({ code, label: ORK_ROLE_LABELS[code] })),
      categories: Object.entries(ORK_EXPERT_CATEGORY_LABELS).map(([code, label]) => ({ code, label })),
    };
  }, { profiles: true }));

  router.put("/admin/profiles/:userId", handle(async ({ pool, actor, req }) => {
    const userId = String(req.params.userId);
    if (!isUuid(userId)) throw new OrkError(404, "NOT_FOUND", "Пользователь не найден.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const role = body.ork_role;
    if (typeof role !== "string" || !(ORK_ROLES as readonly string[]).includes(role)) throw new OrkValidationError("ork_role: неизвестная роль.");
    if (role === "ork_admin" && actor.lkRole !== "admin") throw new OrkError(403, "FORBIDDEN", "Роль администратора раздела назначает только администратор ЛК.");
    const primaryRole = role as typeof ORK_ROLES[number];
    const orkRoles = parseOrkRoles(body as Record<string, unknown>, primaryRole);
    const expertCategories = parseExpertCategories(body.expert_categories ?? body.categories, orkRoles);
    const factoryCoordinator = parseFactoryCoordinatorFlag(body.factory_coordinator, orkRoles);
    const b24 = parseB24Id(body.b24_user_id, "b24_user_id");
    const active = body.active !== false;
    if (active && !b24) throw new OrkValidationError("ID Б24 обязателен для активного профиля ОРК.");
    if (body.active !== undefined && typeof body.active !== "boolean") throw new OrkValidationError("active: true/false.");
    const user = await pool.query("SELECT 1 FROM users WHERE id=$1::uuid", [userId]);
    if (!user.rowCount) throw new OrkError(404, "NOT_FOUND", "Пользователь не найден.");
    try {
      if (b24) {
        await pool.query(
          `UPDATE users SET b24_user_id=$2, updated_at=NOW() WHERE id=$1::uuid`,
          [userId, b24],
        );
      }
      await pool.query(
        `INSERT INTO ork_profiles (user_id, ork_role, ork_roles, b24_user_id, active, expert_categories, factory_coordinator)
         VALUES ($1::uuid, $2, $7::text[], $3, COALESCE($4, TRUE), $5::text[], $6)
         ON CONFLICT (user_id) DO UPDATE SET ork_role=EXCLUDED.ork_role, ork_roles=EXCLUDED.ork_roles,
           b24_user_id=EXCLUDED.b24_user_id, active=COALESCE($4, ork_profiles.active),
           expert_categories=EXCLUDED.expert_categories, factory_coordinator=EXCLUDED.factory_coordinator, updated_at=NOW()`,
        [userId, role, b24, body.active ?? null, expertCategories, factoryCoordinator, orkRoles],
      );
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new OrkError(409, "B24_ID_TAKEN", "Этот ID Б24 уже указан у другого сотрудника.");
      throw error;
    }
    await writeOrkAudit(pool, {
      channel: "lk",
      action: "admin.profile_upsert",
      actorUserId: actor.userId,
      target: userId,
      details: { role, ork_roles: orkRoles, categories: expertCategories, factory_coordinator: factoryCoordinator },
    });
    return { ok: true };
  }, { profiles: true }));

  router.get("/admin/srv-contractors", handle(async ({ pool }) => {
    const r = await pool.query(
      `SELECT id::text, name, contact, region, onec_id, note, active FROM ork_srv_contractors
        WHERE active ORDER BY name`,
    );
    return { items: r.rows };
  }, { profiles: true }));

  router.put("/admin/srv-contractors/:id", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Подрядчик не найден.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new OrkValidationError("name обязателен.");
    const r = await pool.query(
      `UPDATE ork_srv_contractors SET name=$2, contact=COALESCE($3, contact), region=COALESCE($4, region),
         onec_id=COALESCE($5, onec_id), note=COALESCE($6, note), active=COALESCE($7, active), updated_at=NOW()
       WHERE id=$1::uuid RETURNING id::text`,
      [
        id,
        name,
        typeof body.contact === "string" ? body.contact : null,
        typeof body.region === "string" ? body.region : null,
        typeof body.onec_id === "string" ? body.onec_id : null,
        typeof body.note === "string" ? body.note : null,
        typeof body.active === "boolean" ? body.active : null,
      ],
    );
    if (!r.rowCount) throw new OrkError(404, "NOT_FOUND", "Подрядчик не найден.");
    await writeOrkAudit(pool, { channel: "lk", action: "admin.srv_contractor_upsert", actorUserId: actor.userId, target: id });
    return { ok: true };
  }, { profiles: true }));

  router.post("/admin/srv-contractors", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new OrkValidationError("name обязателен.");
    const r = await pool.query<{ id: string }>(
      `INSERT INTO ork_srv_contractors (name, contact, region, onec_id, note)
       VALUES ($1, $2, $3, $4, $5) RETURNING id::text`,
      [
        name,
        typeof body.contact === "string" ? body.contact : "",
        typeof body.region === "string" ? body.region : "",
        typeof body.onec_id === "string" ? body.onec_id : "",
        typeof body.note === "string" ? body.note : "",
      ],
    );
    await writeOrkAudit(pool, {
      channel: "lk",
      action: "admin.srv_contractor_create",
      actorUserId: actor.userId,
      target: r.rows[0]!.id,
    });
    return { id: r.rows[0]!.id };
  }, { profiles: true }));

  router.patch("/claims/:id/srv", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!canEditOrkClaimSettings(actor)) throw new OrkError(403, "FORBIDDEN", "Нет прав на изменение данных SRV.");
    const claim = await pool.query<{ category: string | null }>("SELECT category FROM ork_claims WHERE id=$1::uuid", [id]);
    if (claim.rows[0]?.category !== "SRV") throw new OrkError(422, "NOT_SRV", "Поля подрядчика только для категории SRV.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    await pool.query(
      `UPDATE ork_claims SET
         srv_contractor_id = CASE WHEN $2::text IS NULL THEN srv_contractor_id WHEN $2 = '' THEN NULL ELSE $2::uuid END,
         srv_contractor_name = COALESCE($3, srv_contractor_name),
         srv_act_reference = COALESCE($4, srv_act_reference),
         srv_act_status = COALESCE($5, srv_act_status),
         srv_contractor_responsibility = COALESCE($6, srv_contractor_responsibility),
         srv_recommendation = COALESCE($7, srv_recommendation),
         updated_at = NOW()
       WHERE id = $1::uuid`,
      [
        id,
        body.srv_contractor_id === undefined ? null : String(body.srv_contractor_id ?? ""),
        typeof body.srv_contractor_name === "string" ? body.srv_contractor_name : null,
        typeof body.srv_act_reference === "string" ? body.srv_act_reference : null,
        typeof body.srv_act_status === "string" ? body.srv_act_status : null,
        typeof body.srv_contractor_responsibility === "string" ? body.srv_contractor_responsibility : null,
        typeof body.srv_recommendation === "string" ? body.srv_recommendation : null,
      ],
    );
    await writeOrkAudit(pool, { channel: "lk", action: "claim.srv_patch", actorUserId: actor.userId, target: id });
    return { ok: true };
  }));

  router.get("/admin/settings", handle(async ({ pool }) => loadOrkSettings(pool), { admin: true }));

  router.put("/admin/settings", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let nextExecutor: "agents" | "cowork" | undefined;
    if (body.executor !== undefined) {
      if (!actor.isAdmin) throw new OrkError(403, "FORBIDDEN", "Исполнителя может менять только администратор.");
      if (body.executor !== "agents" && body.executor !== "cowork") {
        throw new OrkValidationError("executor: agents | cowork.");
      }
      nextExecutor = body.executor;
    }
    const threshold = body.thresholdRub;
    if (threshold !== undefined && (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0)) {
      throw new OrkValidationError("thresholdRub: неотрицательное число.");
    }
    if (body.globalTestMode !== undefined && typeof body.globalTestMode !== "boolean") {
      throw new OrkValidationError("globalTestMode: true/false.");
    }
    if (nextExecutor !== undefined) {
      const before = (await loadOrkSettings(pool)).executor;
      if (before !== nextExecutor) {
        await pool.query(
          `UPDATE ork_settings SET executor=$1, executor_changed_at=NOW(), executor_changed_by=$2::uuid,
             updated_at=NOW(), updated_by=$2::uuid WHERE id=1`,
          [nextExecutor, actor.userId],
        );
        await writeOrkAudit(pool, {
          channel: "lk",
          action: "admin.executor_change",
          actorUserId: actor.userId,
          details: { before, after: nextExecutor },
        });
      }
    }
    if (threshold !== undefined || body.globalTestMode !== undefined) {
      await pool.query(
        `UPDATE ork_settings SET second_approver_threshold_rub=COALESCE($1, second_approver_threshold_rub),
           global_test_mode=COALESCE($2, global_test_mode), updated_at=NOW(), updated_by=$3::uuid WHERE id=1`,
        [threshold ?? null, body.globalTestMode ?? null, actor.userId],
      );
      await writeOrkAudit(pool, { channel: "lk", action: "admin.settings_update", actorUserId: actor.userId });
    }
    return loadOrkSettings(pool);
  }, { admin: true }));

  router.get("/admin/webhooks", handle(async ({ pool, req }) => {
    const status = typeof req.query.status === "string" && ["pending", "delivered", "failed"].includes(req.query.status) ? req.query.status : null;
    const r = await pool.query(
      `SELECT id::text, delivery_id, event_type, status, attempts, next_attempt_at, last_http_status, last_error, delivered_at, created_at
         FROM ork_agent_webhook_outbox WHERE ($1::text IS NULL OR status=$1) ORDER BY created_at DESC LIMIT 200`,
      [status],
    );
    const counts = await pool.query("SELECT status, COUNT(*)::int AS n FROM ork_agent_webhook_outbox GROUP BY status");
    return { items: r.rows, counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) };
  }, { admin: true }));

  router.post("/admin/webhooks/:id/retry", handle(async ({ pool, actor, req }) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new OrkError(404, "NOT_FOUND", "Событие не найдено.");
    const r = await pool.query(
      `UPDATE ork_agent_webhook_outbox SET status='pending', attempts=0, next_attempt_at=NOW(), locked_until=NULL, updated_at=NOW()
        WHERE id=$1 AND status='failed' RETURNING id`,
      [id],
    );
    if (!r.rowCount) throw new OrkError(409, "NOT_FAILED", "Повтор доступен только для недоставленных событий.");
    await writeOrkAudit(pool, { channel: "lk", action: "admin.webhook_retry", actorUserId: actor.userId, target: String(id) });
    return { status: await attemptAgentDelivery(pool, id) };
  }, { admin: true }));

  return router;
}
