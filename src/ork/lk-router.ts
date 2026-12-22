import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { attachAccessContext, blockPreviewWrites, type AccessRequest } from "../access/middleware";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { requireAuth } from "../middleware/auth";
import { csrfProtection } from "../middleware/csrf";
import { requireDatabaseReady } from "../middleware/database";
import { apiError } from "../shared/errors";
import {
  canCreateOrkClaim,
  canEditClaimApprovalRoute,
  canEditOrkClaimSettings,
  canSeeClientContacts,
  canSeeOrkDashboard,
  canListOrkClaims,
  canViewClaimApprovalRoute,
  hasOrkClaimTeamView,
  loadOrkActor,
  orkMemberOnlyMessage,
  type OrkActor,
} from "./access";
import {
  archiveOrkClaims,
  assertClaimHumanMutationAllowed,
  canArchiveDeleteClaims,
  canManageDeletedClaims,
  claimIsArchived,
  claimIsSoftDeleted,
  isValidClaimUuid,
  loadClaimLifecycleState,
  purgeOrkClaimsPermanently,
  restoreDeletedOrkClaims,
  softDeleteOrkClaims,
  unarchiveOrkClaims,
} from "./claim-lifecycle";
import type { OrkApprovalCategory, StoredApproverSpec } from "./approval-resolve";
import {
  evaluateStoredRuleBroken,
  resolvePrimaryRule,
} from "./approval-resolve";
import {
  deleteCategoryApprovalRule,
  deleteCategoryRulesForAction,
  deleteClaimApprovalRouteAll,
  deleteClaimApprovalRouteStep,
  getClaimApprovalRoute,
  putClaimApprovalRouteStep,
  type RouteSlotView,
  upsertCategoryApprovalRule,
} from "./approval-route";
import { LK_POSITION_OPTIONS } from "./approval-settings";
import { loadOrkDashboard } from "./dashboard";
import { loadBitrix24Config } from "../bitrix24/config";
import { findActiveSummaryPublicationMeta } from "../bitrix24/tasks/work-repository";
import { buildClaimVisibilitySql, canCommentOnClaim, canViewClaim } from "./claim-access";
import { attemptAgentDelivery } from "./agent-webhook";
import { writeOrkAudit } from "./audit";
import { loadAdminNotifySettings } from "./admin-copy";
import { loadOrkConfig } from "./config";
import { loadOrkAgentsList } from "./agents-screen";
import {
  ORK_CATEGORIES,
  ORK_EXPERT_CATEGORY_LABELS,
  ORK_ROLES,
  ORK_ROLE_LABELS,
  ORK_TYPES,
  orkAgentDisplayTitle,
  shortPersonName,
} from "./format";
import { formatOrkStageAgentLine, isKnownOrkClaimStage } from "./stage-catalog";
import {
  createOrkStage,
  deleteOrkStage,
  ensureOrkStageCache,
  listOrkStagesForAdminUi,
  isOrkStageHidden,
  listOrkStagesForStageChange,
  nextCustomStageCode,
  patchOrkStage,
  type OrkStageGroup,
} from "./stage-registry";
import {
  listApprovalRulesForAgent,
  listApprovalSettings,
  listApproverOptions,
  listWebhookDeliveries,
  updateAdminNotifySettings,
  updateApprovalRule,
  updateSecondRule,
} from "./approval-settings";
import { loadAgentLinkStatus } from "./agent-link-status";
import { retryFailedAgentWebhookDeliveries } from "./agent-link-retry";
import { enqueueAgentEvent, buildDeliveryId } from "./agent-webhook";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { addClaimComment, loadOrkSettings, OrkError, patchClaimByHuman, recordDecision, withTx } from "./service";
import { loadSimilarClaimCases } from "./claim-similar";
import { isClaimProjectExpertEngaged } from "./claim-expert-engaged";
import {
  assignClaimResponsible,
  buildHumanApprovalForm,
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
import {
  buildClaimAgentWork,
  type AgentBlockStored,
  type OpenExpertRequestSnap,
  type PendingApprovalSnap,
} from "./claim-agent-work";
import { srvPaymentHint } from "./srv";
import { loadOrkClaimsList } from "./claims-list";
import { getOrkB24Agents, putOrkB24Agent } from "./agents-b24-admin";
import { patchClaimIntakeByHuman } from "./claim-intake-human";
import { canActOnClaimIntake } from "./claim-intake-access";
import { computeClaimIntake, intakeSectionSubtitle, type ClaimIntakeResult } from "./claim-intake";
import { loadClaimIntakeSource } from "./claim-intake-load";
import {
  listClaimAttachments,
  streamClaimAttachment,
} from "./claim-attachments";
import { getClaimChatForLk, loadClaimChatSummary, postClaimChatByHuman } from "./claim-chat";
import {
  createClaimChatGroup,
  deleteClaimChatGroup,
  ensureCommonThread,
  getClaimChatsScreen,
  getThreadFeedForLk,
  postThreadChatByHuman,
  promoteDmToGroup,
} from "./claim-chat-threads";
import {
  addCommonThreadMembers,
  loadClaimChatParticipants,
  loadClaimChatsPickerSorted,
  loadClaimChatsScreenExtras,
  patchClaimChatGroup,
  removeCommonThreadMember,
} from "./claim-chat-thread-ops";
import { assertClaimChatsFeatureReady, claimChatThreadsTableExists } from "./claim-chat-schema";
import {
  beginIdempotentRequest,
  idempotencyRequestHash,
  loadIdempotencyReplay,
  parseIdempotencyKey,
  storeIdempotency,
} from "./api-idempotency";
import {
  createManualOrkClaim,
  markClaimCompensationReceived,
  patchClaimManualLeadFields,
  releaseClaimManualLead,
  takeClaimManualLead,
  manualLeadExecutorLabel,
} from "./claim-manual-lead";
import { readClaimAgentMeta, CLAIM_BUSINESS_LINE_LABELS } from "./claim-agent-fields";
import { computeClaimSla, slaNormsFromSettings } from "./sla";
import {
  answerAgentQuestion,
  reassignAgentQuestion,
  remindAgentQuestionManual,
  streamAgentQuestionFile,
} from "./agent-questions";
import {
  listAgentQuestionAssignees,
  listOpenAgentQuestionsForActor,
  loadClaimAgentQuestionForCard,
  loadOpenQuestionForAgentWork,
  userMayViewQuestionFile,
} from "./agent-questions-lk";
import { reassignPendingApproval, remindPendingApprovalManual } from "./approval-reassign";
import { previewAgentQuestionAddresseeName } from "./agent-questions-addressee";
import { canActOnDraftHandoff, loadDraftHandoffs, reassignDraftHandoff } from "./claim-draft-handoff";
import { listOpenApprovalInboxForLkScreen } from "./open-approval-inbox";
import {
  OrkValidationError,
  parseB24Id,
  parseExpertCategories,
  parseFactoryCoordinatorFlag,
  parseLkAgentQuestionAnswerBody,
  parseOrkRoles,
  parseText,
} from "./validate";

async function resolveApprovalActor(
  pool: Pool,
  approvalId: string,
  lkUserId: string,
): Promise<{ approverUserId: string; actorUserId: string; actorLabel: string } | null> {
  const direct = await pool.query(
    "SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND NOT closed_without_decision",
    [approvalId, lkUserId],
  );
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
      WHERE aa.approval_id = $1 AND aa.decision IS NULL AND NOT aa.closed_without_decision
      LIMIT 1`,
    [approvalId, lkUserId],
  );
  const row = deputy.rows[0];
  if (!row) {
    const deputyOfClosed = await pool.query<{ closed_note: string | null }>(
      `SELECT aa.closed_note FROM ork_approval_approvers aa
       JOIN user_work_settings ws ON ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $2::uuid
       WHERE aa.approval_id = $1 AND aa.closed_without_decision
       LIMIT 1`,
      [approvalId, lkUserId],
    );
    if (deputyOfClosed.rowCount) {
      const note = deputyOfClosed.rows[0]?.closed_note ?? "";
      if (note.startsWith("Ответил")) {
        throw new OrkError(409, "ALREADY_DECIDED", "Решение по этому запросу уже принято.");
      }
      throw new OrkError(409, "REASSIGNED", "Запрос переназначен другому согласующему.");
    }
    const removed = await pool.query<{ closed_note: string | null }>(
      "SELECT closed_note FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND closed_without_decision",
      [approvalId, lkUserId],
    );
    if (removed.rowCount) {
      const note = removed.rows[0]?.closed_note ?? "";
      if (note.startsWith("Ответил")) {
        throw new OrkError(409, "ALREADY_DECIDED", "Решение по этому запросу уже принято.");
      }
      throw new OrkError(409, "REASSIGNED", "Запрос переназначен другому согласующему.");
    }
    return null;
  }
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
  opts: {
    admin?: boolean;
    settings?: boolean;
    approvals?: boolean;
    profiles?: boolean;
    stagesAdmin?: boolean;
    /** When false, согласующий вне ОРК может вызывать (inbox, решения, карточка по canViewClaim). */
    orkMemberOnly?: boolean;
  } = {},
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const pool = getPool();
      const ar = req as AccessRequest;
      const userId = ar.accessContext?.userId ?? ar.authUser?.id;
      if (!pool || !userId) return fail(res, 503, "SERVICE_UNAVAILABLE", "Сервис недоступен.");
      const actor = await loadOrkActor(pool, userId);
      if (!actor || !actor.hasOrkAccess) return fail(res, 403, "FORBIDDEN", "Раздел «Рекламации» вам недоступен.");
      const memberOnly = opts.orkMemberOnly !== false;
      if (memberOnly && !actor.isOrkParticipant) {
        return fail(res, 403, "FORBIDDEN", orkMemberOnlyMessage());
      }
      if (opts.admin && !actor.isAdmin && !actor.canConfigure) return fail(res, 403, "FORBIDDEN", "Только для администратора раздела.");
      if (opts.profiles && !actor.canManageExpertProfiles) return fail(res, 403, "FORBIDDEN", "Нет прав на справочник экспертов.");
      if (opts.approvals && !actor.canEditApprovalSettings) return fail(res, 403, "FORBIDDEN", "Нет прав на настройку согласований.");
      if (opts.stagesAdmin && !actor.canEditStageSettings) return fail(res, 403, "FORBIDDEN", "Только администратор раздела или администратор ЛК.");
      if (opts.settings && !actor.canEditTechnicalSettings) return fail(res, 403, "FORBIDDEN", "Только для администратора или директора.");
      try {
        const body = await fn({ pool, actor, req: ar, res });
        if (!res.headersSent) {
          setNoStore(res);
          res.status(200).json(body);
        }
      } catch (error) {
        if (error instanceof OrkValidationError) return fail(res, 422, "VALIDATION_ERROR", error.message);
        if (error instanceof OrkError) {
          setNoStore(res);
          const payload = apiError(error.code, error.message) as { error: Record<string, unknown> };
          if (error.details) Object.assign(payload.error, error.details);
          res.status(error.status).json(payload);
          return;
        }
        throw error;
      }
    })().catch(next);
  };
}

function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

function parseClaimRouteId(id: string): string {
  if (!isValidClaimUuid(id)) throw new OrkValidationError("id: UUID рекламации.");
  return id;
}

async function resolveClaimForSubroute(pool: Pool, actor: OrkActor, claimId: string): Promise<void> {
  const r = await pool.query<{ id: string; lk_client_guid: string | null; manager_b24_id: string | null }>(
    `SELECT id::text, lk_client_guid::text, manager_b24_id::text FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const row = r.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  if (!(await canViewClaim(pool, actor, row))) {
    if (actor.isOrkParticipant) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    throw new OrkError(403, "FORBIDDEN", "Претензия недоступна для вашей роли.");
  }
  const lifecycle = await loadClaimLifecycleState(pool, claimId);
  if (lifecycle && claimIsSoftDeleted(lifecycle) && !canManageDeletedClaims(actor)) {
    throw new OrkError(404, "claim_deleted", "Рекламация удалена.");
  }
  if (lifecycle && claimIsArchived(lifecycle) && actorIsProjectExpert(actor.orkRoles) && !canArchiveDeleteClaims(actor)) {
    throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  }
}

function maskIntakeForActor(intake: ClaimIntakeResult, hideContacts: boolean): ClaimIntakeResult {
  if (!hideContacts) return intake;
  return {
    ...intake,
    items: intake.items.map((item) =>
      item.key === "contact" ? { ...item, value_text: "скрыт" } : item,
    ),
    missing: intake.missing.map((m) => (m.key === "contact" ? { ...m, note: null } : m)),
  };
}

function maskClaimEventsForActor<T extends { kind: string; text: string }>(
  events: T[],
  hideContacts: boolean,
): T[] {
  if (!hideContacts) return events;
  return events.map((e) => {
    if (e.kind !== "claim_intake_human") return e;
    if (/«Контакт клиента»/.test(e.text) && /заполнено:/.test(e.text)) {
      return { ...e, text: e.text.replace(/заполнено:[\s\S]*$/, "заполнено.") };
    }
    return e;
  });
}

async function inboxFor(pool: Pool, actor: OrkActor) {
  const r = await listOpenApprovalInboxForLkScreen(pool, actor.userId);
  const catalog = await loadOrkAgentTitleCatalog(pool);
  return r.rows.map((row) => {
    const labels = formatOrkStageAgentLine({
      stage: row.stage as string,
      category: row.category as string | null,
      catalog,
    });
    return { ...row, stage_title: labels.stage_title, agent_title: labels.agent_title, stage_name: labels.stage_name };
  });
}

function displayRouteSpecLabel(
  spec: StoredApproverSpec,
  userNames: Map<string, string>,
  slot: 1 | 2,
): string {
  if (spec.approver_kind === "none") return slot === 2 ? "Без второго" : "Без подтверждения";
  if (spec.approver_kind === "user" && spec.approver_user_id) {
    return userNames.get(spec.approver_user_id) ?? "Сотрудник";
  }
  if (spec.approver_kind === "role" && spec.approver_role) {
    return LK_POSITION_OPTIONS.find((p) => p.code === spec.approver_role)?.label ?? spec.approver_role;
  }
  return "—";
}

/** UI-only merge for open approvals: answered chips + missing first slot when only live pending remain. */
async function enrichApprovalRouteStepsForOpenUi(
  pool: Pool,
  claimId: string,
  route: Awaited<ReturnType<typeof getClaimApprovalRoute>>,
  claim: { category: string | null; lk_client_guid: string | null },
): Promise<void> {
  const openRows = await pool.query<{
    action_code: string;
    approver_slot: number;
    decision: string | null;
    full_name: string;
    user_id: string;
  }>(
    `SELECT a.action_code, aa.approver_slot, aa.decision, u.full_name, u.id::text AS user_id
       FROM ork_approvals a
       JOIN ork_approval_approvers aa ON aa.approval_id = a.id
       JOIN users u ON u.id = aa.user_id
      WHERE a.claim_id = $1::uuid AND a.status = 'pending' AND NOT aa.closed_without_decision`,
    [claimId],
  );
  const byAction = new Map<string, (typeof openRows.rows)[number][]>();
  for (const row of openRows.rows) {
    const list = byAction.get(row.action_code) ?? [];
    list.push(row);
    byAction.set(row.action_code, list);
  }
  const userNames = new Map<string, string>();
  for (const u of route.approver_options?.users ?? []) {
    userNames.set(u.id, u.full_name);
  }

  for (const step of route.steps) {
    if (step.state === "done" || !step.has_open_request) continue;
    const rows = byAction.get(step.action_code) ?? [];
    const base = step.slots;
    const pendingOnly = base.length > 0 && base.every((s) => s.source === "pending");
    if (!rows.some((r) => r.decision) && !pendingOnly) continue;

    type UiSlot = RouteSlotView & { answered_decision?: string | null };
    const merged: UiSlot[] = [];
    for (const slot of [1, 2] as const) {
      const decided = rows.find((r) => r.approver_slot === slot && r.decision);
      if (decided) {
        merged.push({
          slot,
          approver_kind: "user",
          approver_user_id: decided.user_id,
          approver_role: null,
          display_name: decided.full_name,
          source: "pending",
          source_label: "",
          claim_override: false,
          broken: false,
          condition_key: null,
          answered_decision: decided.decision,
        });
        continue;
      }
      const live = base.find((s) => s.slot === slot);
      if (live) {
        merged.push(live);
        continue;
      }
      if (slot === 1 && pendingOnly) {
        const primary = await resolvePrimaryRule(pool, {
          claimId,
          category: claim.category,
          actionCode: step.action_code,
          stage: step.stage_code,
          clientGuid: claim.lk_client_guid,
        });
        if (primary && primary.spec.approver_kind !== "none") {
          const broken = await evaluateStoredRuleBroken(pool, primary.spec, claim.lk_client_guid);
          const source =
            primary.layer === "claim" ? "claim" : primary.layer === "category" ? "category" : "general";
          merged.push({
            slot: 1,
            approver_kind: primary.spec.approver_kind,
            approver_user_id: primary.spec.approver_user_id,
            approver_role: primary.spec.approver_role,
            display_name: displayRouteSpecLabel(primary.spec, userNames, 1),
            source,
            source_label: "",
            claim_override: source === "claim",
            broken,
            condition_key: null,
          });
        }
      }
    }
    if (merged.length) {
      merged.sort((a, b) => a.slot - b.slot);
      step.slots = merged;
    }
  }
}

export function createOrkLkRouter(): express.Router {
  const router = express.Router();
  router.use((_req: Request, res: Response, next: NextFunction) => {
    if (!loadOrkConfig().enabled) return fail(res, 404, "NOT_FOUND", "Not found");
    next();
  });
  router.use(requireDatabaseReady, requireAuth, attachAccessContext);
  router.use((_req: Request, _res: Response, next: NextFunction) => {
    const pool = getPool();
    if (!pool) return next();
    void ensureOrkStageCache(pool).then(() => next()).catch(next);
  });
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
      `SELECT COUNT(*)::int AS n FROM ork_approval_approvers aa
        JOIN ork_approvals a ON a.id=aa.approval_id
        JOIN ork_claims c ON c.id = a.claim_id
        WHERE aa.decision IS NULL AND NOT aa.closed_without_decision AND a.status='pending'
          AND c.archived_at IS NULL AND c.deleted_at IS NULL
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
    let chatsWaitingMe = 0;
    if (canListOrkClaims(actor)) {
      const cl = await loadOrkClaimsList(pool, actor);
      chatsWaitingMe = cl.tabs.waiting_me;
    }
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
        canEditClaimApprovalRoute: canEditClaimApprovalRoute(actor),
        canEditStageSettings: actor.canEditStageSettings,
        canEditTechnicalSettings: actor.canEditTechnicalSettings,
        canCreateClaim: canCreateOrkClaim(actor),
        canArchiveClaims: canArchiveDeleteClaims(actor) && !actorIsProjectExpert(actor.orkRoles),
        canManageDeletedClaims: canManageDeletedClaims(actor),
        b24UserId: actor.b24UserId, scope: actor.scope,
        receivesAdminCopies: adminNotify.userId === actor.userId,
      },
      menu: {
        approvals: actor.hasOrkAccess,
        claims: canListOrkClaims(actor),
        chats: canListOrkClaims(actor),
        dashboard: canSeeOrkDashboard(actor),
        agents: actor.isOrkParticipant && (actor.scope === "all" || actor.canConfigure),
        settings: actor.isOrkParticipant && actor.canEditApprovalSettings,
        messengerLinks: actor.lkRole === "admin",
        profiles: actor.isOrkParticipant && actor.canManageExpertProfiles,
        profile: true,
      },
      messengerDeliveryEnabled: config.messengerDeliveryEnabled,
      notifications: { quietFrom: p.rows[0]?.quiet_from ?? null, quietTo: p.rows[0]?.quiet_to ?? null, emailCopy: p.rows[0]?.email_copy ?? false },
      pendingCount: count.rows[0]?.n ?? 0,
      chats_waiting_me: chatsWaitingMe,
      settings: { globalTestMode: settings.globalTestMode, thresholdRub: settings.thresholdRub },
    };
  }, { orkMemberOnly: false }));

  router.get("/inbox", handle(async ({ pool, actor }) => ({ items: await inboxFor(pool, actor) }), { orkMemberOnly: false }));

  router.get("/approvals", handle(async ({ pool, actor, req }) => {
    const tab = typeof req.query.tab === "string" ? req.query.tab : "waiting_me";
    if (tab === "waiting_second") {
      const r = await pool.query(
        `SELECT a.id, a.stage, a.question, a.amount::float8 AS amount, a.due_at, c.claim_no, c.id::text AS claim_id
           FROM ork_approvals a
           JOIN ork_claims c ON c.id = a.claim_id
          WHERE a.status = 'pending' AND a.awaiting_second
            AND c.archived_at IS NULL AND c.deleted_at IS NULL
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
            AND c.archived_at IS NULL AND c.deleted_at IS NULL
            AND aa.decided_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow'
          ORDER BY a.decided_at DESC`,
        [actor.userId],
      );
      return { items: r.rows };
    }
    const items = await inboxFor(pool, actor);
    const reminders = await pool.query(
      `SELECT r.id::text, r.approval_id, r.claim_id::text, r.reminder_type, r.summary, r.created_at
         FROM ork_approver_reminder_inbox r
         JOIN ork_claims c ON c.id = r.claim_id AND c.archived_at IS NULL AND c.deleted_at IS NULL
        WHERE r.user_id = $1::uuid
        ORDER BY r.created_at DESC LIMIT 40`,
      [actor.userId],
    );
    return { items, reminders: reminders.rows };
  }, { orkMemberOnly: false }));

  router.get("/agents", handle(async ({ pool, actor }) => loadOrkAgentsList(pool, actor.userId)));

  router.get("/agent-link", handle(async ({ pool }) => loadAgentLinkStatus(pool)));

  router.post("/agent-link/retry", handle(async ({ pool, actor }) => {
    await retryFailedAgentWebhookDeliveries(pool, actor.userId);
    return loadAgentLinkStatus(pool);
  }));

  router.get("/settings/approvals", handle(async ({ pool }) => listApprovalSettings(pool), { approvals: true }));

  router.get("/settings/approver-options", handle(async ({ pool }) => listApproverOptions(pool), { approvals: true }));

  router.put("/settings/approvals/:actionCode/category/:category", handle(async ({ pool, actor, req }) => {
    const cat = String(req.params.category).toUpperCase();
    await upsertCategoryApprovalRule(pool, actor.userId, String(req.params.actionCode), cat as OrkApprovalCategory, (req.body ?? {}) as Record<string, unknown>);
    return { ok: true };
  }, { approvals: true }));

  router.delete("/settings/approvals/:actionCode/category/:category", handle(async ({ pool, actor, req }) => {
    const cat = String(req.params.category).toUpperCase();
    await deleteCategoryApprovalRule(pool, actor.userId, String(req.params.actionCode), cat as OrkApprovalCategory);
    return { ok: true };
  }, { approvals: true }));

  router.delete("/settings/approvals/:actionCode/categories", handle(async ({ pool, actor, req }) => {
    await deleteCategoryRulesForAction(pool, actor.userId, String(req.params.actionCode));
    return { ok: true };
  }, { approvals: true }));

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

  router.get("/settings/connection-audit", handle(async ({ pool }) => {
    const r = await pool.query(
      `SELECT a.action, a.target AS agent_code, a.details, a.created_at, u.full_name AS actor_name
         FROM ork_audit_log a
         LEFT JOIN users u ON u.id = a.actor_user_id
        WHERE a.action IN ('b24.agent_linked', 'b24.agent_unlinked')
        ORDER BY a.created_at DESC
        LIMIT 80`,
    );
    return { items: r.rows };
  }, { approvals: true }));

  router.get("/settings/stages", handle(async ({ pool }) => {
    await ensureOrkStageCache(pool);
    const agents = await pool.query<{ code: string; title: string }>(
      `SELECT code, title FROM ork_agents WHERE section = 'ork' AND active ORDER BY sort_order, code`,
    );
    const existing = await pool.query<{ code: string; stage_group: string }>(`SELECT code, stage_group FROM ork_stages`);
    const codeHints: Record<string, string> = {};
    for (const g of ["P", "M", "F"] as const) {
      try {
        codeHints[g] = nextCustomStageCode(g, existing.rows.map((r) => r.code));
      } catch {
        codeHints[g] = `${g}8`;
      }
    }
    return {
      items: listOrkStagesForAdminUi(),
      agents: agents.rows,
      next_code_hints: codeHints,
    };
  }, { approvals: true }));

  router.patch("/settings/stages/:code", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    await patchOrkStage(pool, actor.userId, String(req.params.code), {
      title: typeof body.title === "string" ? body.title : undefined,
      scale_short: typeof body.scale_short === "string" ? body.scale_short : undefined,
      default_agent: typeof body.default_agent === "string" ? body.default_agent : undefined,
      hidden: typeof body.hidden === "boolean" ? body.hidden : undefined,
    });
    return { ok: true };
  }, { stagesAdmin: true }));

  router.post("/settings/stages", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const group = String(body.group ?? "").trim() as OrkStageGroup;
    if (!["P", "M", "F"].includes(group)) throw new OrkValidationError("group: P | M | F.");
    const created = await createOrkStage(pool, actor.userId, {
      title: String(body.title ?? ""),
      scale_short: String(body.scale_short ?? ""),
      group,
      after_code: body.after_code === null || body.after_code === undefined ? null : String(body.after_code).trim(),
      default_agent: String(body.default_agent ?? ""),
    });
    return { ok: true, code: created.code };
  }, { stagesAdmin: true }));

  router.delete("/settings/stages/:code", handle(async ({ pool, actor, req }) => {
    await deleteOrkStage(pool, actor.userId, String(req.params.code));
    return { ok: true };
  }, { stagesAdmin: true }));

  router.get("/claims", handle(async ({ pool, actor }) => {
    if (!canListOrkClaims(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Список рекламаций недоступен для вашей роли.");
    }
    return loadOrkClaimsList(pool, actor);
  }));

  router.post("/claims", handle(async ({ pool, actor, req }) => {
    if (!canCreateOrkClaim(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Создавать рекламации могут только координаторы ОРК.");
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const created = await createManualOrkClaim(pool, actor, body);
    await writeOrkAudit(pool, { channel: "lk", action: "claim.manual_create", actorUserId: actor.userId, target: created.claim_id });
    return created;
  }));

  router.post("/claims/:id/take-manual", handle(async ({ pool, actor, req }) => {
    if (!canEditOrkClaimSettings(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Нет прав на ведение рекламации.");
    }
    const id = parseClaimRouteId(String(req.params.id));
    const r = await takeClaimManualLead(pool, id, actor);
    return { ok: true, message: r.message, outbox_id: r.outbox_id };
  }));

  router.post("/claims/:id/release-manual", handle(async ({ pool, actor, req }) => {
    if (!canEditOrkClaimSettings(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Нет прав на ведение рекламации.");
    }
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const r = await releaseClaimManualLead(pool, id, actor);
    return { ok: true, message: r.message, outbox_id: r.outbox_id };
  }));

  router.patch("/claims/:id/manual", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch = {
      stage: typeof body.stage === "string" ? body.stage.trim() : undefined,
      business_line: body.business_line === null ? null : typeof body.business_line === "string" ? body.business_line.trim() : undefined,
      status_label: body.status_label === null ? null : typeof body.status_label === "string" ? body.status_label : undefined,
      due_at: body.due_at === null ? null : typeof body.due_at === "string" ? body.due_at.trim() : undefined,
      responsible_user_id:
        body.responsible_user_id === null ? null : typeof body.responsible_user_id === "string" ? body.responsible_user_id.trim() : undefined,
      manager_summary: typeof body.manager_summary === "string" ? body.manager_summary : undefined,
      publish_manager_summary: body.publish_manager_summary === true,
    };
    const r = await patchClaimManualLeadFields(pool, id, actor, patch);
    return { ok: true, message: r.message, outbox_id: r.outbox_id };
  }));

  router.post("/claims/archive", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const r = await archiveOrkClaims(pool, actor, body);
    return { ok: true, ...r };
  }));

  router.post("/claims/unarchive", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const r = await unarchiveOrkClaims(pool, actor, body);
    return { ok: true, ...r };
  }));

  router.post("/claims/delete", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const r = await softDeleteOrkClaims(pool, actor, body);
    return { ok: true, ...r };
  }));

  router.post("/claims/restore", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const r = await restoreDeletedOrkClaims(pool, actor, body);
    return { ok: true, ...r };
  }));

  router.post("/claims/purge", handle(async ({ pool, actor, req }) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const r = await purgeOrkClaimsPermanently(pool, actor, body);
    return { ok: true, ...r };
  }));

  router.post("/claims/:id/compensation", handle(async ({ pool, actor, req }) => {
    if (!canEditOrkClaimSettings(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Нет прав на отметку возмещения.");
    }
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const amountRaw = body.amount;
    const amount =
      amountRaw === undefined || amountRaw === null || amountRaw === "" ? null : Number(amountRaw);
    if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
      throw new OrkValidationError("amount: неотрицательное число.");
    }
    const comment =
      body.comment === undefined || body.comment === null ? null : parseText(body.comment, "comment", 2000, false);
    const r = await markClaimCompensationReceived(pool, id, actor, amount, comment);
    return { ok: true, message: r.message, outbox_id: r.outbox_id };
  }));

  router.get("/dashboard", handle(async ({ pool, actor }) => {
    if (!canSeeOrkDashboard(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Дашборд рекламаций вам недоступен.");
    }
    return loadOrkDashboard(pool, actor);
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
              c.responsible_user_id::text, ru.full_name AS responsible_full_name, c.draft_decisions,
              c.manual_by::text, c.manual_at, c.lk_source, mu.full_name AS manual_by_name,
              c.archived_at, c.archive_reason, c.deleted_at, c.delete_reason,
              c.b24_task_title, c.intake_no_data, c.intake_flags, c.waiting_client,
              au.full_name AS archived_by_name, du.full_name AS deleted_by_name
         FROM ork_claims c
         LEFT JOIN users ru ON ru.id = c.responsible_user_id
         LEFT JOIN users mu ON mu.id = c.manual_by
         LEFT JOIN users au ON au.id = c.archived_by
         LEFT JOIN users du ON du.id = c.deleted_by
        WHERE c.id=$1::uuid`,
      [id],
    );
    const claim = r.rows[0];
    if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!(await canViewClaim(pool, actor, claim))) {
      if (actor.isOrkParticipant) {
        throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
      }
      throw new OrkError(403, "FORBIDDEN", "Претензия недоступна для вашей роли.");
    }
    const lifecycle = await loadClaimLifecycleState(pool, id);
    if (lifecycle && claimIsSoftDeleted(lifecycle) && !canManageDeletedClaims(actor)) {
      throw new OrkError(404, "claim_deleted", "Рекламация удалена.");
    }
    if (lifecycle && claimIsArchived(lifecycle) && actorIsProjectExpert(actor.orkRoles) && !canArchiveDeleteClaims(actor)) {
      throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    }
    const lifecycleMode: "active" | "archived" | "deleted" =
      lifecycle && claimIsSoftDeleted(lifecycle)
        ? "deleted"
        : lifecycle && claimIsArchived(lifecycle)
          ? "archived"
          : "active";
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
      `SELECT a.id, a.stage, a.agent_code, a.question, a.options, a.amount::float8 AS amount, a.draft_kind, a.draft_text, a.due_at,
              a.status, a.decision, a.decided_at, a.created_at, a.rules_applied,
              COALESCE((SELECT json_agg(json_build_object('userId', aa.user_id, 'name', u.full_name, 'role', aa.ork_role,
                  'reason', aa.reason, 'decision', aa.decision, 'comment', aa.comment, 'channel', aa.channel,
                  'decidedAt', aa.decided_at, 'maxDelivery', aa.max_delivery_status, 'edited_draft_text', aa.edited_draft_text,
                  'closed_without_decision', aa.closed_without_decision, 'closed_note', aa.closed_note,
                  'handed_off_by', aa.handed_off_by, 'handed_off_at', aa.handed_off_at)
                  ORDER BY aa.created_at)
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
    await ensureOrkStageCache(pool);
    const uiStages = listOrkStagesForStageChange({ currentStage: claim.stage as string | null });
    const stageIdx = uiStages.findIndex((s) => s.code === claim.stage);
    const catalogRes = await pool.query<{ code: string; title: string; responsibility: string }>(
      `SELECT code, title, responsibility FROM ork_agents WHERE section = 'ork' AND active ORDER BY sort_order, code`,
    );
    const claimCategory = claim.category as string | null;
    const agentCode = String(claim.current_agent_code ?? "").trim() || null;
    const claimStageLabels = formatOrkStageAgentLine({
      stage: claim.stage as string | null,
      category: claimCategory,
      agent_code: agentCode,
      catalog: catalogRes.rows,
    });
    const agentTitle = claimStageLabels.agent_title;
    const approvalRows = approvals.rows.map((a) => {
      const labels = formatOrkStageAgentLine({
        stage: a.stage as string,
        category: claimCategory,
        agent_code: (a as { agent_code?: string | null }).agent_code ?? null,
        catalog: catalogRes.rows,
      });
      return {
        ...a,
        stage_title: labels.stage_title,
        agent_title: labels.agent_title,
        stage_name: labels.stage_name,
        mine: (a.approvers as Array<{ userId: string; decision: string | null }>).some((x) => x.userId === actor.userId && !x.decision) && a.status === "pending",
      };
    });
    const pendingMine = approvalRows.some((a) => a.mine);
    const teamView = hasOrkClaimTeamView(actor);
    const agentQuestion = await loadClaimAgentQuestionForCard(
      pool,
      id,
      claim.stage as string | null,
      actor,
    );
    const agentQuestionTurn = Boolean(agentQuestion?.status === "open" && agentQuestion?.can_answer);
    let cardMode: "full" | "manager_only" | "approver" = "full";
    if (!teamView) cardMode = pendingMine || agentQuestionTurn ? "approver" : "manager_only";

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

    const openExpertForAgentWork = await loadOpenExpertRequest(pool, id);
    const manualByEarly = claim.manual_by as string | null;
    const enrichTeam = cardMode === "full";
    let agentLinkForResponse: Awaited<ReturnType<typeof loadAgentLinkStatus>> | null = null;
    if (enrichTeam) {
      agentLinkForResponse = await loadAgentLinkStatus(pool);
    }
    const needAgentLinkForWork = lifecycleMode === "active" && !claim.closed_at && !manualByEarly;
    let agentLinkForWork: Awaited<ReturnType<typeof loadAgentLinkStatus>> | null = null;
    if (needAgentLinkForWork) {
      agentLinkForWork = agentLinkForResponse ?? (await loadAgentLinkStatus(pool));
    }
    const failureAgentLeadForWork = Boolean(
      agentLinkForWork && !agentLinkForWork.healthy && agentLinkForWork.executor === "agents",
    );
    const pendingApprovalsForWork: PendingApprovalSnap[] = approvalRows
      .filter((a) => a.status === "pending")
      .map((a) => ({
        status: String(a.status),
        stage_name: a.stage_name as string | null,
        stage_title: a.stage_title as string | null,
        stage: a.stage as string | null,
        approvers: (a.approvers as Array<{ userId: string; name: string; role?: string | null; decision: string | null }>) ?? [],
      }));
    const openQuestionForWork = await loadOpenQuestionForAgentWork(pool, id);
    const agentWork = buildClaimAgentWork({
      agentBlocks: (claim.agent_blocks ?? []) as AgentBlockStored[],
      catalog: catalogRes.rows,
      currentAgentCode: (claim.current_agent_code as string | null) ?? null,
      stage: claim.stage as string | null,
      category: claimCategory,
      lifecycleMode,
      closedAt: claim.closed_at as Date | null,
      manualBy: manualByEarly,
      failureAgentLead: failureAgentLeadForWork,
      openExpertRequest: openExpertForAgentWork as OpenExpertRequestSnap | null,
      pendingApprovals: pendingApprovalsForWork,
      pendingDraftAction: null,
      canEditClaimActions: false,
      viewerUserId: actor.userId,
      viewerName: actor.fullName,
      openQuestion: openQuestionForWork,
    });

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
        agent_work: agentWork,
        manager_view: managerView,
        approvals: [],
        events: [],
        stages: [],
        canComment: false,
      };
    }

    const canViewRoute = canViewClaimApprovalRoute(actor) && !actorIsProjectExpert(actor.orkRoles);
    let approvalRouteOverrideCount = 0;
    if (canViewRoute) {
      const oc = await pool.query<{ n: number }>(
        `SELECT COUNT(DISTINCT action_code)::int AS n FROM ork_claim_approval_route WHERE claim_id = $1::uuid`,
        [id],
      );
      approvalRouteOverrideCount = oc.rows[0]?.n ?? 0;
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
      claimCategory,
    );
    const stageScale = buildClaimStageScale({
      currentStage: claim.stage as string | null,
      claimType: claim.claim_type as string | null,
      category: claimCategory,
      history: stageHistory,
      catalog: catalogRes.rows,
    });
    let repeatOf = Array.isArray(claim.repeat_of) ? (claim.repeat_of as string[]) : [];
    if (repeatOf.length && !canManageDeletedClaims(actor)) {
      const repeatNums = repeatOf.map((v) => Number(String(v).trim())).filter((n) => Number.isFinite(n) && n > 0);
      if (repeatNums.length) {
        const alive = await pool.query<{ b24_task_id: string }>(
          "SELECT b24_task_id::text FROM ork_claims WHERE b24_task_id = ANY($1::bigint[]) AND deleted_at IS NULL",
          [repeatNums],
        );
        const ok = new Set(alive.rows.map((x) => x.b24_task_id));
        repeatOf = repeatOf.filter((id) => ok.has(String(id)));
      }
    }
    const mediaCount = Array.isArray((claim.fields as { media?: unknown })?.media)
      ? ((claim.fields as { media: unknown[] }).media.length)
      : 0;
    const openExpertRequest = enrichTeam ? openExpertForAgentWork : null;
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
    const waitingClientRaw = claim.waiting_client as { since_at?: string; note?: string } | null;
    const waitingOn = buildClaimWaitingOn({
      closedAt: claim.closed_at as Date | null,
      agentTitle: agentTitle,
      slaDueAt: claimSla.sla_due_at,
      waitingClient:
        waitingClientRaw && waitingClientRaw.since_at
          ? { since_at: String(waitingClientRaw.since_at), note: String(waitingClientRaw.note ?? "") }
          : null,
      agentQuestion:
        agentQuestion?.status === "open" && agentQuestion.addressee
          ? {
              addressee_name: String((agentQuestion.addressee as { name?: string }).name ?? ""),
              escalate_at:
                typeof agentQuestion.escalate_at === "string"
                  ? agentQuestion.escalate_at
                  : agentQuestion.escalate_at instanceof Date
                    ? agentQuestion.escalate_at.toISOString()
                    : null,
            }
          : null,
      approvals: approvalRows.map((a) => ({
        status: String(a.status),
        due_at: a.due_at as Date | null,
        approvers: (a.approvers as Array<{ name: string; decision: string | null }>) ?? [],
      })),
    });
    const norms = slaNormsFromSettings(settings);
    const canEditActions = canEditOrkClaimSettings(actor) && lifecycleMode === "active";
    const canArchiveActions = canArchiveDeleteClaims(actor) && !actorIsProjectExpert(actor.orkRoles);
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
            decision: (a.decision as string | null) ?? null,
            approvers: (a.approvers as Array<{ decision: string | null; edited_draft_text?: string | null }>) ?? [],
          })),
        )
      : [];
    const draftHandoffs = enrichTeam ? await loadDraftHandoffs(pool, id) : [];
    const draftAssigneeKinds = new Set(
      draftHandoffs.filter((h) => h.assignee_user_id === actor.userId).map((h) => h.draft_kind),
    );
    let pendingDraft: ReturnType<typeof firstDraftNeedingAction> = null;
    if (enrichTeam) {
      if (canEditActions) pendingDraft = firstDraftNeedingAction(enrichedDrafts);
      else if (draftAssigneeKinds.size) pendingDraft = firstDraftNeedingAction(enrichedDrafts, draftAssigneeKinds);
    }
    const canDecideDraftHandoff = Boolean(
      pendingDraft
        && (canEditActions || draftAssigneeKinds.has(pendingDraft.kind)),
    );
    let teamAssignees: Array<{ user_id: string; full_name: string; ork_role: string | null }> = [];
    let projectExperts: Array<{ user_id: string; full_name: string; expert_categories: string[]; factory_coordinator: boolean; label: string }> = [];
    let approvalForm: Awaited<ReturnType<typeof buildHumanApprovalForm>> | null = null;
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
      try {
        approvalForm = await buildHumanApprovalForm(pool, id);
      } catch (err) {
        console.error("ORK claim card: approval_form failed", err);
        approvalForm = null;
      }
    }
    const responsibleUserId = claim.responsible_user_id as string | null;
    const responsibleDisplay = responsibleUserId ? String(claim.responsible_full_name ?? "").trim() || null : null;
    const manualBy = claim.manual_by as string | null;
    const agentLink = agentLinkForResponse;
    const agentMeta = readClaimAgentMeta((claim.fields ?? {}) as Record<string, unknown>);
    const bizLabel = agentMeta.business_line ? CLAIM_BUSINESS_LINE_LABELS[agentMeta.business_line] ?? agentMeta.business_line : null;
    const fieldsObj = (claim.fields ?? {}) as Record<string, unknown>;
    const compensationMarked = Boolean(fieldsObj.compensation_marked);
    const claimStageCode = String(claim.stage ?? "");
    const manualExecutor =
      manualBy
        ? manualLeadExecutorLabel(manualBy, String(claim.manual_by_name ?? ""), actor.userId)
        : agentTitle;
    const failureAgentLead = Boolean(
      agentLinkForResponse &&
        !agentLinkForResponse.healthy &&
        agentLinkForResponse.executor === "agents" &&
        !manualBy &&
        !claim.closed_at,
    );
    const agentQuestionAddresseeHint =
      enrichTeam && lifecycleMode === "active" && canViewRoute
        ? await previewAgentQuestionAddresseeName(pool, {
            id,
            category: claimCategory,
            stage: claimStageCode,
            client_is_top: Boolean(claim.client_is_top),
            client_is_key: Boolean(claim.client_is_key),
            amount_estimate: claim.amount_estimate as string | null,
            repeat_of: repeatOf,
            lk_client_guid: claim.lk_client_guid as string | null,
            responsible_user_id: responsibleUserId,
            agent_blocks: claim.agent_blocks,
          })
        : null;
    const intakeSource = await loadClaimIntakeSource(pool, id);
    const hideContacts = !canSeeClientContacts(actor);
    let intake = maskIntakeForActor(computeClaimIntake(intakeSource), hideContacts);
    if (hideContacts && claim.fields && typeof claim.fields === "object") {
      const f = { ...(claim.fields as Record<string, unknown>) };
      if (f.client_contact) f.client_contact = "";
      claim.fields = f;
    }
    const can_edit_intake = canActOnClaimIntake(actor, {
      responsible_user_id: claim.responsible_user_id as string | null,
      closed_at: claim.closed_at as Date | null,
      archived_at: claim.archived_at as Date | null,
      deleted_at: claim.deleted_at as Date | null,
    });
    const chatSummary = await loadClaimChatSummary(pool, id);
    const agentWorkFull = buildClaimAgentWork({
      agentBlocks: (claim.agent_blocks ?? []) as AgentBlockStored[],
      catalog: catalogRes.rows,
      currentAgentCode: (claim.current_agent_code as string | null) ?? null,
      stage: claim.stage as string | null,
      category: claimCategory,
      lifecycleMode,
      closedAt: claim.closed_at as Date | null,
      manualBy,
      failureAgentLead: failureAgentLeadForWork && lifecycleMode === "active",
      openExpertRequest: (openExpertForAgentWork ?? null) as OpenExpertRequestSnap | null,
      pendingApprovals: pendingApprovalsForWork,
      pendingDraftAction: pendingDraft,
      canEditClaimActions: canEditActions,
      viewerUserId: actor.userId,
      viewerName: actor.fullName,
      openQuestion: openQuestionForWork,
    });
    return {
      card_mode: cardMode,
      agent_work: agentWorkFull,
      payment_hint: paymentHint,
      payment_hint_text: paymentHint ? "Не оплачивать подрядчику до решения по претензии" : null,
      intake: {
        ...intake,
        section_subtitle: intakeSectionSubtitle(intake),
      },
      can_edit_intake,
      chat: {
        ...chatSummary,
        can_write: can_edit_intake && !manualBy && lifecycleMode === "active" && !claim.closed_at,
      },
      claim: {
        ...claim,
        client_display_name: (claim.client_name as string)?.trim() ? claim.client_name : "Клиент не указан",
        b24_task_subtitle:
          (claim.client_name as string)?.trim() ? null : String(claim.b24_task_title ?? "").trim() || null,
        repeat_of: repeatOf,
        sla_targets: claim.sla,
        sla: claimSla.sla,
        sla_due_at: claimSla.sla_due_at,
        sla_kind: claimSla.sla_kind,
        stage_title: claimStageLabels.stage_title,
        stage_name: claimStageLabels.stage_name,
        effective_test_mode: claim.test_mode || settings.globalTestMode,
        stage_index: stageIdx,
        agent_title: agentTitle ?? null,
        responsible_user_id: responsibleUserId,
        responsible_name: responsibleDisplay ?? (agentTitle ? agentTitle : null),
        category_label: claim.category ? ORK_CATEGORIES[claim.category as string] ?? claim.category : null,
        type_label: claim.claim_type ? ORK_TYPES[claim.claim_type as string] ?? claim.claim_type : null,
        decision_amount:
          typeof (claim.fields as { decision_amount?: unknown })?.decision_amount === "number"
            ? (claim.fields as { decision_amount: number }).decision_amount
            : null,
        media_count: mediaCount,
        lk_source: claim.lk_source ?? "b24",
        manual_by: manualBy,
        manual_at: claim.manual_at ?? null,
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
      agents_catalog: enrichTeam
        ? catalogRes.rows.map((r) => ({ code: r.code, title: orkAgentDisplayTitle(r.code, r.title, catalogRes.rows) }))
        : [],
      canEditSrv: canEditOrkClaimSettings(actor) && lifecycleMode === "active",
      canEditClaimActions: canEditActions,
      canArchiveClaimActions: canArchiveActions,
      canManageDeletedClaims: canManageDeletedClaims(actor),
      lifecycle_mode: lifecycleMode,
      lifecycle_banner: lifecycleMode === "archived"
        ? {
            at: claim.archived_at,
            by: claim.archived_by_name ? shortPersonName(String(claim.archived_by_name)) : null,
            reason: claim.archive_reason,
          }
        : lifecycleMode === "deleted"
          ? {
              at: claim.deleted_at,
              by: claim.deleted_by_name ? shortPersonName(String(claim.deleted_by_name)) : null,
              reason: claim.delete_reason,
            }
          : null,
      can_view_approval_route: canViewRoute,
      can_edit_approval_route: canEditClaimApprovalRoute(actor) && !claim.closed_at,
      agent_question_addressee_hint: agentQuestionAddresseeHint,
      approval_route_override_count: canViewRoute ? approvalRouteOverrideCount : 0,
      isExpertViewer,
      agent_link: agentLink,
      manual_lead: enrichTeam
        ? {
            active: Boolean(manualBy),
            lk_source: String(claim.lk_source ?? "b24"),
            executor_label: manualExecutor,
            manual_user_id: manualBy,
            manual_user_name: claim.manual_by_name ?? null,
            can_take: canEditActions && lifecycleMode === "active" && !claim.closed_at && !manualBy,
            can_release: Boolean(lifecycleMode === "active" && manualBy && manualBy === actor.userId && !claim.closed_at),
            can_edit_fields: Boolean(lifecycleMode === "active" && manualBy && manualBy === actor.userId && !claim.closed_at),
            direction_label: bizLabel,
            status_label: claim.agent_status_label ?? null,
            failure_agent_lead: failureAgentLead && lifecycleMode === "active",
            agent_stopped_stage: failureAgentLead ? claimStageLabels.stage_title : null,
          }
        : null,
      compensation_action: enrichTeam && canEditActions && !compensationMarked && (claimStageCode === "F4" || claimStageCode === "F5")
        ? { available: true }
        : { available: false },
      manager_summary_draft: typeof fieldsObj.manager_summary_draft === "string" ? fieldsObj.manager_summary_draft : "",
      manager_summary_published: typeof fieldsObj.manager_summary_published === "string" ? fieldsObj.manager_summary_published : "",
      ...(canEditActions
        ? {
            team_assignees: teamAssignees,
            project_experts: projectExperts,
            approval_form: approvalForm,
          }
        : {}),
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
      draft_handoffs: draftHandoffs.map((h) => ({
        draft_kind: h.draft_kind,
        assignee_user_id: h.assignee_user_id,
        assignee_name: h.assignee_name,
        handed_off_by: h.handed_off_by,
        handed_off_at: h.handed_off_at,
      })),
      can_decide_pending_draft: canDecideDraftHandoff,
      stages: uiStages,
      manager_view: managerView,
      approvals: approvalRows,
      events: maskClaimEventsForActor(events.rows, hideContacts),
      agent_question: agentQuestion,
      canComment:
        teamView ||
        pendingMine ||
        agentQuestionTurn ||
        Boolean(openExpertRequest && openExpertRequest.expert_user_id === actor.userId),
    };
  }, { orkMemberOnly: false }));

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
      const nextStage = typeof body.stage === "string" ? body.stage.trim() : "";
      if (!nextStage) throw new OrkValidationError("stage: код этапа.");
      await ensureOrkStageCache(pool);
      if (!isKnownOrkClaimStage(nextStage)) throw new OrkValidationError(`Неизвестный этап stage: ${nextStage}.`);
      if (isOrkStageHidden(nextStage) && prior.rows[0].stage !== nextStage) {
        throw new OrkValidationError("Этот этап скрыт и недоступен для смены.");
      }
      changes.push({ field: "stage", before: prior.rows[0].stage, after: nextStage });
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
    const r = await patchClaimByHuman(pool, id, actor, changes, workComment);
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
    const r = await assignClaimResponsible(pool, id, actor, userId);
    await writeOrkAudit(pool, { channel: "lk", action: "claim.assign", actorUserId: actor.userId, target: id });
    return { ok: true, message: r.message, outbox_id: r.outboxId };
  }));

  router.get("/claims/:id/approval-route", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!canViewClaimApprovalRoute(actor) || actorIsProjectExpert(actor.orkRoles)) {
      throw new OrkError(403, "FORBIDDEN", "Путь согласования недоступен.");
    }
    const route = await getClaimApprovalRoute(pool, id, actor);
    const claimBrief = await pool.query<{ category: string | null; lk_client_guid: string | null }>(
      `SELECT category, lk_client_guid::text FROM ork_claims WHERE id = $1::uuid`,
      [id],
    );
    if (claimBrief.rows[0]) {
      await enrichApprovalRouteStepsForOpenUi(pool, id, route, claimBrief.rows[0]);
    }
    const overridden = await pool.query<{ action_code: string }>(
      `SELECT DISTINCT action_code FROM ork_claim_approval_route WHERE claim_id = $1::uuid`,
      [id],
    );
    return {
      ...route,
      claim_override_actions: overridden.rows.map((row) => row.action_code),
    };
  }));

  router.put("/claims/:id/approval-route/:actionCode", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    return putClaimApprovalRouteStep(pool, id, String(req.params.actionCode), actor, (req.body ?? {}) as Record<string, unknown>);
  }));

  router.delete("/claims/:id/approval-route/:actionCode", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const slotRaw = req.query.slot;
    const slot = slotRaw === "1" || slotRaw === "2" ? (Number(slotRaw) as 1 | 2) : undefined;
    return deleteClaimApprovalRouteStep(pool, id, String(req.params.actionCode), actor, slot);
  }));

  router.delete("/claims/:id/approval-route", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    return deleteClaimApprovalRouteAll(pool, id, actor);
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
    const r = await requestApprovalByHuman(pool, id, actor, { stage, approverUserId, question });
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
    const r = await requestClaimExpert(pool, id, actor, expertUserId, question);
    await writeOrkAudit(pool, { channel: "lk", action: "claim.expert_request", actorUserId: actor.userId, target: id });
    return { ok: true, message: r.message, outbox_id: r.outboxId };
  }));

  router.post("/claims/:id/drafts/:kind/reassign", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    const kind = String(req.params.kind || "").trim();
    if (!isUuid(id) || !kind) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const returnToSelf = body.return_to_self === true;
    const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
    if (!returnToSelf && !isUuid(userId)) throw new OrkValidationError("user_id: идентификатор сотрудника.");
    const r = await reassignDraftHandoff(pool, id, kind, actor, { user_id: userId || undefined, return_to_self: returnToSelf });
    return { ok: true, message: r.message };
  }));

  router.post("/claims/:id/drafts/:kind/decision", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    const kind = String(req.params.kind || "").trim();
    if (!isUuid(id) || !kind) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const allow = await canActOnDraftHandoff(pool, id, kind, actor);
    if (!allow.canDecide && !canEditOrkClaimSettings(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Нет прав согласовать этот черновик.");
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const decision = body.decision;
    if (decision !== "agreed" && decision !== "edited") throw new OrkValidationError("decision: agreed | edited.");
    const editedText = body.text === undefined || body.text === null ? null : parseText(body.text, "text", 20000, false);
    const r = await decideUnlinkedDraft(pool, id, kind, actor, decision, editedText);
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
    if (!row.rows[0]) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!(await canCommentOnClaim(pool, actor, { id, ...row.rows[0] }))) {
      if (actor.isOrkParticipant) {
        throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
      }
      throw new OrkError(403, "FORBIDDEN", "Комментарий недоступен для вашей роли.");
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = parseText(body.text, "text", 4000);
    const category = typeof body.category === "string" ? body.category : null;
    const expertReply = body.expert_reply === true;
    const r = await addClaimComment(pool, id, actor, text, category, expertReply);
    await writeOrkAudit(pool, { channel: "lk", action: "claim.comment", actorUserId: actor.userId, target: id });
    return { ok: true, message: r.message, eventId: r.eventId, open_timeline_comments: true };
  }, { orkMemberOnly: false }));

  router.get("/agent-questions/assignees", handle(async ({ pool }) => {
    const items = await listAgentQuestionAssignees(pool);
    return { items };
  }, { orkMemberOnly: false }));

  router.get("/agent-questions/open", handle(async ({ pool, actor }) => {
    const items = await listOpenAgentQuestionsForActor(pool, actor);
    return { items };
  }, { orkMemberOnly: false }));

  router.post("/agent-questions/:id/answer", handle(async ({ pool, actor, req }) => {
    const questionId = String(req.params.id);
    const parsed = parseLkAgentQuestionAnswerBody(req.body);
    await answerAgentQuestion(pool, {
      questionId,
      actor,
      optionKey: parsed.optionKey,
      ownText: parsed.ownText,
      remember: parsed.remember,
      channel: "lk",
      files: parsed.files.length ? parsed.files : undefined,
    });
    return { ok: true };
  }, { orkMemberOnly: false }));

  router.post("/agent-questions/:id/reassign", handle(async ({ pool, actor, req }) => {
    const questionId = String(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
    if (!isUuid(userId)) throw new OrkValidationError("user_id: идентификатор сотрудника.");
    await reassignAgentQuestion(pool, questionId, actor, userId);
    return { ok: true };
  }, { orkMemberOnly: false }));

  router.post("/agent-questions/:id/remind", handle(async ({ pool, actor, req }) => {
    const questionId = String(req.params.id);
    await remindAgentQuestionManual(pool, questionId, actor);
    return { ok: true };
  }, { orkMemberOnly: false }));

  router.get(
    "/agent-questions/:id/files/:fileId",
    handle(async ({ pool, actor, req, res }) => {
      const questionId = String(req.params.id);
      const fileId = String(req.params.fileId);
      if (!(await userMayViewQuestionFile(pool, questionId, actor))) {
        throw new OrkError(403, "FORBIDDEN", "Файл недоступен.");
      }
      await streamAgentQuestionFile(pool, questionId, fileId, res);
      return null;
    }, { orkMemberOnly: false }),
  );

  router.post("/approvals/:id/reassign", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!/^apr_[A-Za-z0-9]{8,40}$/.test(id)) throw new OrkError(404, "NOT_FOUND", "Запрос не найден.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.return_to_self === true) {
      const r = await reassignPendingApproval(pool, id, actor, { return_to_self: true });
      return { ok: true, message: r.message };
    }
    const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
    if (!isUuid(userId)) throw new OrkValidationError("user_id: идентификатор сотрудника.");
    const r = await reassignPendingApproval(pool, id, actor, { user_id: userId });
    return { ok: true, message: r.message };
  }));

  router.post("/approvals/:id/remind", handle(async ({ pool, actor, req }) => {
    const id = String(req.params.id);
    if (!/^apr_[A-Za-z0-9]{8,40}$/.test(id)) throw new OrkError(404, "NOT_FOUND", "Запрос не найден.");
    const r = await remindPendingApprovalManual(pool, id, actor);
    return { ok: true, message: r.message };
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
    if (result.kind === "reassigned") {
      fail(res, 409, "REASSIGNED", "Запрос переназначен другому согласующему.");
      return null;
    }
    if (result.kind === "already_decided" || result.kind === "closed") {
      fail(res, 409, "ALREADY_DECIDED", "Решение по этому запросу уже принято.");
      return null;
    }
    return { result: result.kind };
  }, { orkMemberOnly: false }));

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
    const body = (req.body ?? {}) as Record<string, unknown>;
    await withTx(pool, async (db) => {
      await assertClaimHumanMutationAllowed(db, id, { actor, lock: true });
      const claim = await db.query<{ category: string | null }>("SELECT category FROM ork_claims WHERE id=$1::uuid", [id]);
      if (claim.rows[0]?.category !== "SRV") throw new OrkError(422, "NOT_SRV", "Поля подрядчика только для категории SRV.");
      await db.query(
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
      await writeOrkAudit(db, { channel: "lk", action: "claim.srv_patch", actorUserId: actor.userId, target: id });
    });
    return { ok: true };
  }));

  router.get("/admin/b24-agents", handle(async ({ pool }) => getOrkB24Agents(pool), { approvals: true }));

  router.put("/admin/b24-agents/:agentCode", handle(async ({ pool, actor, req }) => {
    if (!actor.isAdmin) throw new OrkError(403, "FORBIDDEN", "Меняет администратор.");
    return putOrkB24Agent(pool, String(req.params.agentCode), req.body, actor.userId);
  }, { approvals: true }));

  router.patch("/claims/:id/intake", handle(async ({ pool, actor, req }) => {
    const id = parseClaimRouteId(String(req.params.id));
    return patchClaimIntakeByHuman(pool, id, actor, (req.body ?? {}) as Record<string, unknown>);
  }));

  router.get("/claims/:id/attachments", handle(async ({ pool, actor, req }) => {
    const id = parseClaimRouteId(String(req.params.id));
    await resolveClaimForSubroute(pool, actor, id);
    return { items: await listClaimAttachments(pool, id) };
  }, { orkMemberOnly: false }));

  router.get("/claims/:id/attachments/:attId", handle(async ({ pool, actor, req, res }) => {
    const id = parseClaimRouteId(String(req.params.id));
    await resolveClaimForSubroute(pool, actor, id);
    await streamClaimAttachment(pool, id, String(req.params.attId), res);
    return null;
  }, { orkMemberOnly: false }));

  router.get("/claims/:id/chat", handle(async ({ pool, actor, req }) => {
    const id = parseClaimRouteId(String(req.params.id));
    await resolveClaimForSubroute(pool, actor, id);
    const afterRaw = typeof req.query.after_id === "string" ? Number(req.query.after_id) : 0;
    const afterId = Number.isFinite(afterRaw) && afterRaw > 0 ? Math.floor(afterRaw) : 0;
    return getClaimChatForLk(pool, id, actor, afterId);
  }, { orkMemberOnly: false }));

  router.post("/claims/:id/chat", handle(async ({ pool, actor, req }) => {
    const id = parseClaimRouteId(String(req.params.id));
    await resolveClaimForSubroute(pool, actor, id);
    const scopedRoute = `${req.method} ${req.originalUrl.split("?")[0]}`;
    const key = parseIdempotencyKey(req.header("idempotency-key")?.trim() ?? "");
    const hash = idempotencyRequestHash(scopedRoute, req.body);
    const text = typeof (req.body as { text?: string })?.text === "string" ? (req.body as { text: string }).text : "";
    if (!(await claimChatThreadsTableExists(pool))) {
      if (key) {
        const prior = await loadIdempotencyReplay(pool, key, scopedRoute, hash);
        if (prior === "conflict") {
          throw new OrkError(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key уже использован с другим телом запроса.");
        }
        if (prior) return prior.body;
      }
      const legacy = await postClaimChatByHuman(pool, id, actor, text);
      if (key) await storeIdempotency(pool, key, scopedRoute, hash, 200, legacy);
      return legacy;
    }
    let outboxIds: number[] = [];
    const result = await withTx(pool, async (db) => {
      if (key) {
        const begun = await beginIdempotentRequest(db, key, scopedRoute, hash);
        if (begun === "conflict") {
          throw new OrkError(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key уже использован с другим телом запроса.");
        }
        if (begun) return begun.body as { id: number; outboxId?: number | null };
      }
      const threadId = await ensureCommonThread(db, id);
      const posted = await postThreadChatByHuman(db, id, threadId, actor, text);
      outboxIds = posted.outboxIds;
      const body = { id: posted.id, outboxId: posted.outboxIds[0] ?? null };
      if (key) await storeIdempotency(db, key, scopedRoute, hash, 200, { id: body.id, outboxId: body.outboxId });
      return body;
    });
    if (outboxIds.length) {
      const { deliverSoon } = await import("./agent-webhook");
      for (const oid of outboxIds) deliverSoon(pool, oid);
    }
    return { id: result.id, outboxId: result.outboxId ?? null };
  }, { orkMemberOnly: false }));

  router.get("/claim-chats/claims", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const q = typeof req.query.q === "string" ? req.query.q : "";
    return loadClaimChatsPickerSorted(pool, actor, q);
  }, { orkMemberOnly: false }));

  router.get("/claim-chats/claims/:id", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    await resolveClaimForSubroute(pool, actor, id);
    const base = await getClaimChatsScreen(pool, id, actor);
    const extras = await loadClaimChatsScreenExtras(pool, id, actor, base as unknown as Record<string, unknown>);
    return { ...base, ...extras };
  }, { orkMemberOnly: false }));

  router.get("/claim-chats/claims/:id/participants", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    await resolveClaimForSubroute(pool, actor, id);
    return loadClaimChatParticipants(pool, id, actor);
  }, { orkMemberOnly: false }));

  router.post("/claim-chats/claims/:id/common-members", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    await resolveClaimForSubroute(pool, actor, id);
    const body = (req.body ?? {}) as { agent_codes?: string[]; user_ids?: string[] };
    await addCommonThreadMembers(pool, id, actor, {
      agent_codes: Array.isArray(body.agent_codes) ? body.agent_codes.map(String) : [],
      user_ids: Array.isArray(body.user_ids) ? body.user_ids.map(String) : [],
    });
    return { ok: true };
  }, { orkMemberOnly: false }));

  router.delete("/claim-chats/claims/:id/common-members", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    await resolveClaimForSubroute(pool, actor, id);
    const body = (req.body ?? {}) as { kind?: string; user_id?: string; agent_code?: string };
    const kind = body.kind === "agent" ? "agent" : "human";
    await removeCommonThreadMember(pool, id, actor, {
      kind,
      user_id: body.user_id,
      agent_code: body.agent_code,
    });
    return { ok: true };
  }, { orkMemberOnly: false }));

  router.patch("/claim-chats/claims/:id/threads/:threadId", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    const threadId = Number(req.params.threadId);
    if (!Number.isFinite(threadId) || threadId <= 0) throw new OrkError(422, "VALIDATION_ERROR", "Некорректная переписка.");
    await resolveClaimForSubroute(pool, actor, id);
    const body = (req.body ?? {}) as { title?: string; agent_codes?: string[]; user_ids?: string[] };
    await patchClaimChatGroup(pool, id, threadId, actor, {
      title: body.title,
      agent_codes: Array.isArray(body.agent_codes) ? body.agent_codes.map(String) : [],
      user_ids: Array.isArray(body.user_ids) ? body.user_ids.map(String) : [],
    });
    return { ok: true };
  }, { orkMemberOnly: false }));

  router.get("/claim-chats/claims/:id/threads/:threadId/messages", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    const threadId = Number(req.params.threadId);
    if (!Number.isFinite(threadId) || threadId <= 0) throw new OrkError(422, "VALIDATION_ERROR", "Некорректная переписка.");
    await resolveClaimForSubroute(pool, actor, id);
    const afterRaw = typeof req.query.after_id === "string" ? Number(req.query.after_id) : 0;
    const beforeRaw = typeof req.query.before_id === "string" ? Number(req.query.before_id) : 0;
    const view = req.query.view === "all" ? "all" : "important";
    return getThreadFeedForLk(pool, id, threadId, actor, {
      afterId: afterRaw > 0 ? afterRaw : undefined,
      beforeId: beforeRaw > 0 ? beforeRaw : undefined,
      view,
    });
  }, { orkMemberOnly: false }));

  router.post("/claim-chats/claims/:id/threads/:threadId/messages", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    const threadId = Number(req.params.threadId);
    if (!Number.isFinite(threadId) || threadId <= 0) throw new OrkError(422, "VALIDATION_ERROR", "Некорректная переписка.");
    await resolveClaimForSubroute(pool, actor, id);
    const scopedRoute = `${req.method} ${req.originalUrl.split("?")[0]}`;
    const key = parseIdempotencyKey(req.header("idempotency-key")?.trim() ?? "");
    const hash = idempotencyRequestHash(scopedRoute, req.body);
    const text = typeof (req.body as { text?: string })?.text === "string" ? (req.body as { text: string }).text : "";
    let outboxIds: number[] = [];
    const result = await withTx(pool, async (db) => {
      if (key) {
        const begun = await beginIdempotentRequest(db, key, scopedRoute, hash);
        if (begun === "conflict") {
          throw new OrkError(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key уже использован с другим телом запроса.");
        }
        if (begun) return begun.body as { id: number; outboxIds?: number[] };
      }
      const posted = await postThreadChatByHuman(db, id, threadId, actor, text);
      outboxIds = posted.outboxIds;
      const body = { id: posted.id };
      if (key) await storeIdempotency(db, key, scopedRoute, hash, 200, body);
      return { ...body, outboxIds: posted.outboxIds };
    });
    if (outboxIds.length) {
      const { deliverSoon } = await import("./agent-webhook");
      for (const oid of outboxIds) deliverSoon(pool, oid);
    }
    return { id: result.id };
  }, { orkMemberOnly: false }));

  router.post("/claim-chats/claims/:id/groups", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    await resolveClaimForSubroute(pool, actor, id);
    const body = (req.body ?? {}) as { title?: string; agent_codes?: string[]; user_ids?: string[] };
    return createClaimChatGroup(pool, id, actor, {
      title: body.title,
      agent_codes: Array.isArray(body.agent_codes) ? body.agent_codes.map(String) : [],
      user_ids: Array.isArray(body.user_ids) ? body.user_ids.map(String) : [],
    });
  }, { orkMemberOnly: false }));

  router.delete("/claim-chats/claims/:id/threads/:threadId", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    const threadId = Number(req.params.threadId);
    if (!Number.isFinite(threadId) || threadId <= 0) throw new OrkError(422, "VALIDATION_ERROR", "Некорректная переписка.");
    await resolveClaimForSubroute(pool, actor, id);
    await deleteClaimChatGroup(pool, id, threadId, actor);
    return { ok: true };
  }, { orkMemberOnly: false }));

  router.post("/claim-chats/claims/:id/threads/:threadId/promote", handle(async ({ pool, actor, req }) => {
    await assertClaimChatsFeatureReady(pool);
    const id = parseClaimRouteId(String(req.params.id));
    const threadId = Number(req.params.threadId);
    if (!Number.isFinite(threadId) || threadId <= 0) throw new OrkError(422, "VALIDATION_ERROR", "Некорректная переписка.");
    await resolveClaimForSubroute(pool, actor, id);
    const body = (req.body ?? {}) as { agent_codes?: string[]; user_ids?: string[] };
    return promoteDmToGroup(pool, id, threadId, actor, {
      agent_codes: Array.isArray(body.agent_codes) ? body.agent_codes.map(String) : [],
      user_ids: Array.isArray(body.user_ids) ? body.user_ids.map(String) : [],
    });
  }, { orkMemberOnly: false }));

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
