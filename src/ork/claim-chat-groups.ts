import type { Pool, PoolClient } from "pg";
import type { OrkActor } from "./access";
import { canActOnClaimIntake } from "./claim-intake-access";
import { OrkError } from "./errors";
import { claimChatStorageReady } from "./claim-chat-common-thread";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { orkStageTitle, resolveOrkAgentTitle, defaultAgentCodeForStage } from "./stage-catalog";
import {
  computeClaimChatWriteFlags,
  findMyDmThreadRow,
  isLkRoleAdmin,
  loadActiveOrkAgentCodeSet,
  loadClaimDmAgentCodes,
} from "./claim-chat-dm";
import { humanRoleLabel } from "./claim-chat-groups-label";
import { toMskIso, ORK_ROLE_LABELS, type OrkRole } from "./format";
import { normalizeOrkRoles, actorIsProjectExpert } from "./profile-roles";

type Db = Pool | PoolClient;

const MAX_GROUP_TITLE = 40;
const USER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateGroupUserUuidList(userIds: string[]): void {
  for (const id of userIds) {
    if (!USER_UUID_RE.test(id)) {
      throw new OrkError(422, "VALIDATION_ERROR", "Некорректный идентификатор сотрудника.");
    }
  }
}

function orkRolesOnlyExpert(orkRoles: OrkRole[]): boolean {
  return actorIsProjectExpert(orkRoles) && !orkRoles.some((r) => r !== "project_expert");
}

function actorForClaimIntakeCheck(row: {
  id: string;
  full_name: string;
  role: string;
  ork_role: OrkRole | null;
  ork_roles: string[] | null;
  profile_active: boolean | null;
}): OrkActor {
  const orkRoles = row.profile_active ? normalizeOrkRoles(row.ork_role, row.ork_roles) : [];
  const isAdmin = row.role === "admin" || orkRoles.includes("ork_admin");
  return {
    userId: row.id,
    fullName: row.full_name,
    lkRole: row.role,
    orkRole: orkRoles[0] ?? null,
    orkRoles,
    isAdmin,
    canConfigure: row.role === "admin" || row.role === "director" || row.role === "rop",
    canManageExpertProfiles: false,
    canEditApprovalSettings: false,
    canEditStageSettings: false,
    canEditTechnicalSettings: false,
    b24UserId: null,
    maxLinked: false,
    expertCategories: [],
    factoryCoordinator: false,
    scope: "combined",
    hasOrkAccess: true,
    isOrkParticipant: true,
    hasPendingApprovals: false,
  };
}

const LK_ROLE_LABELS: Record<string, string> = {
  admin: "администратор",
  manager: "менеджер",
  coordinator: "координатор",
  director: "директор",
  rop: "РОП",
  assistant: "ассистент",
};

export function userCandidateRoleLabel(row: {
  role: string;
  ork_role: OrkRole | null;
  ork_roles: string[] | null;
  profile_active: boolean | null;
}): string {
  const orkRoles = row.profile_active ? normalizeOrkRoles(row.ork_role, row.ork_roles) : [];
  if (orkRoles.length) {
    const primary = orkRoles[0] ?? row.ork_role;
    return primary ? (ORK_ROLE_LABELS[primary] ?? primary) : "";
  }
  if (row.role === "admin") return "администратор";
  return LK_ROLE_LABELS[row.role] ?? row.role;
}

async function assertGroupKeepsExtraParticipant(db: Db, threadId: number, creatorId: string | null): Promise<void> {
  const r = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND removed_at IS NULL
        AND NOT (member_kind = 'human' AND user_id = $2::uuid)`,
    [threadId, creatorId],
  );
  if (Number(r.rows[0]?.n ?? 0) < 1) {
    throw new OrkError(422, "VALIDATION_ERROR", "Отметьте хотя бы одного агента или сотрудника.");
  }
}

export type GroupThreadRow = {
  id: number;
  claim_id: string;
  title: string;
  created_by_user_id: string | null;
};

export type GroupAccess = {
  thread: GroupThreadRow;
  mode: "member_rw" | "admin_ro";
  isMember: boolean;
};

type ClaimRow = {
  stage: string | null;
  current_agent_code: string | null;
  category: string | null;
  manual_by: string | null;
  closed_at: Date | null;
  archived_at: Date | null;
  deleted_at: Date | null;
  responsible_user_id: string | null;
};

function truncateTitle40(text: string): string {
  const t = text.trim();
  if (t.length <= MAX_GROUP_TITLE) return t;
  if (MAX_GROUP_TITLE <= 1) return "…";
  return `${t.slice(0, MAX_GROUP_TITLE - 1)}…`;
}

export function buildAutoGroupTitle(input: {
  agentTitles: string[];
  userNames: string[];
}): string {
  const names: string[] = [];
  for (const n of input.agentTitles) {
    if (n.trim()) names.push(n.trim());
  }
  for (const n of input.userNames) {
    if (n.trim()) names.push(n.trim());
  }
  const extra = Math.max(0, names.length - 2);
  let base = names.slice(0, 2).join(", ");
  if (extra > 0) base += ` и ещё ${extra}`;
  return truncateTitle40(base);
}

async function loadThreadRow(db: Db, claimId: string, threadId: number): Promise<(GroupThreadRow & { kind: string; deleted_at: Date | null }) | null> {
  const r = await db.query<{
    id: string;
    claim_id: string;
    kind: string;
    title: string;
    created_by_user_id: string | null;
    deleted_at: Date | null;
  }>(
    `SELECT id::text, claim_id::text, kind, title, created_by_user_id::text, deleted_at
       FROM ork_claim_chat_threads WHERE id = $1 AND claim_id = $2::uuid`,
    [threadId, claimId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    claim_id: row.claim_id,
    title: row.title,
    created_by_user_id: row.created_by_user_id,
    kind: row.kind,
    deleted_at: row.deleted_at,
  };
}

export async function isActiveGroupHumanMember(db: Db, threadId: number, userId: string): Promise<boolean> {
  const r = await db.query<{ ok: string }>(
    `SELECT 1::text AS ok FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL LIMIT 1`,
    [threadId, userId],
  );
  return Boolean(r.rows[0]);
}

export async function isActiveGroupAgentMember(db: Db, threadId: number, agentCode: string): Promise<boolean> {
  const r = await db.query<{ ok: string }>(
    `SELECT 1::text AS ok FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL LIMIT 1`,
    [threadId, agentCode],
  );
  return Boolean(r.rows[0]);
}

export async function resolveGroupThreadAccess(
  db: Db,
  claimId: string,
  actor: OrkActor,
  threadId: number,
): Promise<GroupAccess | null> {
  if (!(await claimChatStorageReady(db))) return null;
  const row = await loadThreadRow(db, claimId, threadId);
  if (!row || row.kind !== "group" || row.deleted_at) return null;
  const thread: GroupThreadRow = {
    id: row.id,
    claim_id: row.claim_id,
    title: row.title,
    created_by_user_id: row.created_by_user_id,
  };
  const isMember = await isActiveGroupHumanMember(db, thread.id, actor.userId);
  if (isMember) return { thread, mode: "member_rw", isMember: true };
  if (isLkRoleAdmin(actor)) return { thread, mode: "admin_ro", isMember: false };
  return null;
}

export async function loadMyGroupAgentCodes(db: Db, claimId: string, humanUserId: string): Promise<string[]> {
  const r = await db.query<{ code: string }>(
    `SELECT DISTINCT m.agent_code AS code
       FROM ork_claim_chat_thread_members m
       JOIN ork_claim_chat_threads t ON t.id = m.thread_id
      WHERE t.claim_id = $1::uuid AND t.kind = 'group' AND t.deleted_at IS NULL
        AND m.member_kind = 'agent' AND m.removed_at IS NULL AND m.agent_code IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM ork_claim_chat_thread_members hm
           WHERE hm.thread_id = t.id AND hm.member_kind = 'human' AND hm.user_id = $2::uuid AND hm.removed_at IS NULL
        )
      ORDER BY code`,
    [claimId, humanUserId],
  );
  return r.rows.map((x) => x.code);
}

export async function listGroupMembers(db: Db, threadId: number, createdBy: string | null) {
  const catalog = await loadOrkAgentTitleCatalog(db);
  const rows = await db.query<{
    member_kind: string;
    user_id: string | null;
    agent_code: string | null;
    full_name: string | null;
  }>(
    `SELECT m.member_kind, m.user_id::text, m.agent_code, u.full_name
       FROM ork_claim_chat_thread_members m
       LEFT JOIN users u ON u.id = m.user_id
      WHERE m.thread_id = $1 AND m.removed_at IS NULL
      ORDER BY m.id ASC`,
    [threadId],
  );
  return rows.rows.map((row) => {
    if (row.member_kind === "agent") {
      const code = row.agent_code ?? "";
      return {
        kind: "agent" as const,
        code,
        title: resolveOrkAgentTitle(code, catalog) ?? code,
        is_creator: false,
      };
    }
    const userId = row.user_id ?? "";
    return {
      kind: "human" as const,
      user_id: userId,
      title: row.full_name ?? "",
      is_creator: createdBy != null && userId === createdBy,
    };
  });
}

export async function insertGroupSystemMessage(
  db: Db,
  input: {
    claimId: string;
    threadId: number;
    stage: string;
    actor: OrkActor;
    text: string;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO ork_claim_chat_messages (
       claim_id, thread_id, stage, author_kind, author_user_id, author_name, author_role_label, text, message_kind
     ) VALUES ($1::uuid, $2, $3, 'human', $4::uuid, $5, $6, $7, 'system')`,
    [
      input.claimId,
      input.threadId,
      input.stage,
      input.actor.userId,
      input.actor.fullName,
      humanRoleLabel(input.actor),
      input.text,
    ],
  );
}

function normalizeCodes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== "string") continue;
    const t = x.trim();
    if (!t || out.includes(t)) continue;
    out.push(t);
  }
  return out;
}

function normalizeUserIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const x of raw) {
    const t = typeof x === "string" ? x.trim() : "";
    if (!t || out.includes(t)) continue;
    out.push(t);
  }
  return out;
}

export async function assertCanPickAgents(db: Db, codes: string[]): Promise<void> {
  const active = await loadActiveOrkAgentCodeSet(db);
  for (const code of codes) {
    if (!active.has(code)) {
      throw new OrkError(422, "VALIDATION_ERROR", `Агент «${code}» недоступен.`);
    }
  }
}

export async function assertCanPickUsers(
  db: Db,
  claim: ClaimRow,
  userIds: string[],
  opts?: { threadId?: number },
): Promise<void> {
  if (!userIds.length) return;
  validateGroupUserUuidList(userIds);
  const r = await db.query<{
    id: string;
    full_name: string;
    role: string;
    status: string;
    ork_role: OrkRole | null;
    ork_roles: string[] | null;
    profile_active: boolean | null;
  }>(
    `SELECT u.id::text, u.full_name, u.role, u.status, p.ork_role, p.ork_roles, p.active AS profile_active
       FROM users u
       LEFT JOIN ork_profiles p ON p.user_id = u.id
      WHERE u.id = ANY($1::uuid[])`,
    [userIds],
  );
  const byId = new Map(r.rows.map((row) => [row.id, row]));
  for (const id of userIds) {
    if (opts?.threadId != null && (await isActiveGroupHumanMember(db, opts.threadId, id))) {
      continue;
    }
    const row = byId.get(id);
    if (!row || row.status !== "active") {
      throw new OrkError(422, "VALIDATION_ERROR", "Указан недействующий сотрудник.");
    }
    const target = actorForClaimIntakeCheck(row);
    if (orkRolesOnlyExpert(target.orkRoles)) {
      throw new OrkError(422, "VALIDATION_ERROR", "Эксперта проекта нельзя добавить в группу.");
    }
    if (!canActOnClaimIntake(target, claim)) {
      throw new OrkError(422, "VALIDATION_ERROR", `${row.full_name} не может писать в этой рекламации.`);
    }
  }
}

async function resolveDisplayNamesForAutoTitle(
  db: Db,
  orderedAgentCodes: string[],
  orderedUserIds: string[],
  excludeCreatorId: string | null,
): Promise<{ agentTitles: string[]; userNames: string[] }> {
  const catalog = await loadOrkAgentTitleCatalog(db);
  const agentTitles = orderedAgentCodes.map((c) => resolveOrkAgentTitle(c, catalog) ?? c);
  const userIds = orderedUserIds.filter((id) => id !== excludeCreatorId);
  const userNames: string[] = [];
  if (userIds.length) {
    const r = await db.query<{ id: string; full_name: string }>(
      `SELECT id::text, full_name FROM users WHERE id = ANY($1::uuid[])`,
      [userIds],
    );
    const byId = new Map(r.rows.map((x) => [x.id, x.full_name]));
    for (const id of userIds) {
      const name = byId.get(id);
      if (name) userNames.push(name);
    }
  }
  return { agentTitles, userNames };
}

async function autoTitleFromThreadMembers(db: Db, threadId: number, creatorId: string | null): Promise<string> {
  const agents = await db.query<{ agent_code: string }>(
    `SELECT agent_code FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'agent' AND removed_at IS NULL ORDER BY id`,
    [threadId],
  );
  const humans = await db.query<{ user_id: string }>(
    `SELECT user_id::text FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'human' AND removed_at IS NULL ORDER BY id`,
    [threadId],
  );
  const names = await resolveDisplayNamesForAutoTitle(
    db,
    agents.rows.map((x) => x.agent_code),
    humans.rows.map((x) => x.user_id),
    creatorId,
  );
  return buildAutoGroupTitle(names);
}

async function ensureHumanMember(db: Db, threadId: number, userId: string, addedBy: string): Promise<void> {
  await db.query(
    `UPDATE ork_claim_chat_thread_members SET removed_at = NULL, added_by_user_id = $3::uuid, added_at = NOW()
      WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NOT NULL`,
    [threadId, userId, addedBy],
  );
  await db.query(
    `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, user_id, added_by_user_id)
     SELECT $1, 'human', $2::uuid, $3::uuid
      WHERE NOT EXISTS (
        SELECT 1 FROM ork_claim_chat_thread_members
         WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL
      )`,
    [threadId, userId, addedBy],
  );
}

async function ensureAgentMember(db: Db, threadId: number, agentCode: string, addedBy: string): Promise<void> {
  await db.query(
    `UPDATE ork_claim_chat_thread_members SET removed_at = NULL, added_by_user_id = $3::uuid, added_at = NOW()
      WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NOT NULL`,
    [threadId, agentCode, addedBy],
  );
  await db.query(
    `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, agent_code, added_by_user_id)
     SELECT $1, 'agent', $2, $3::uuid
      WHERE NOT EXISTS (
        SELECT 1 FROM ork_claim_chat_thread_members
         WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL
      )`,
    [threadId, agentCode, addedBy],
  );
}

function assertGroupWriteAllowed(actor: OrkActor, claim: ClaimRow, access: GroupAccess): void {
  const flags = computeClaimChatWriteFlags(actor, claim);
  if (!flags.can_write) {
    const reason = flags.cannot_write_reason ?? "no_right";
    if (reason === "manual") throw new OrkError(409, "MANUAL_MODE", "Рекламация ведётся вручную, агент не подключён.");
    if (reason === "closed") throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
  }
  if (access.mode === "admin_ro") throw new OrkError(403, "FORBIDDEN", "Администратор может только читать группу.");
  if (!access.isMember) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
}

export async function listClaimChatGroupCandidates(pool: Pool, claimId: string, actor: OrkActor, claim: ClaimRow) {
  const flags = computeClaimChatWriteFlags(actor, claim);
  if (!flags.can_write) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const { codes: inClaimCodes, leaderCode } = await loadClaimDmAgentCodes(pool, claimId, claim);
  const inClaim = new Set(inClaimCodes);
  const active = await loadActiveOrkAgentCodeSet(pool);
  const agentRows = await pool.query<{ code: string }>(
    `SELECT code FROM ork_agents WHERE section = 'ork' AND active ORDER BY sort_order, code`,
  );
  const agents = agentRows.rows.map((row) => ({
    code: row.code,
    title: resolveOrkAgentTitle(row.code, catalog) ?? row.code,
    leads_stage: row.code === leaderCode,
    in_claim: inClaim.has(row.code),
  }));
  const usersRes = await pool.query<{
    user_id: string;
    full_name: string;
    role: string;
    responsible: boolean;
    ork_role: OrkRole | null;
    ork_roles: string[] | null;
    profile_active: boolean | null;
  }>(
    `SELECT u.id::text AS user_id, u.full_name, u.role,
            COALESCE(c.responsible_user_id = u.id, FALSE) AS responsible,
            p.ork_role, p.ork_roles, p.active AS profile_active
       FROM users u
       CROSS JOIN ork_claims c
       LEFT JOIN ork_profiles p ON p.user_id = u.id
      WHERE c.id = $1::uuid AND u.status = 'active' AND u.id <> $2::uuid`,
    [claimId, actor.userId],
  );
  const users: Array<{
    user_id: string;
    full_name: string;
    role_label: string;
    is_responsible: boolean;
  }> = [];
  for (const row of usersRes.rows) {
    const target = actorForClaimIntakeCheck({
      id: row.user_id,
      full_name: row.full_name,
      role: row.role,
      ork_role: row.ork_role,
      ork_roles: row.ork_roles,
      profile_active: row.profile_active,
    });
    if (orkRolesOnlyExpert(target.orkRoles)) continue;
    if (!canActOnClaimIntake(target, claim)) continue;
    users.push({
      user_id: row.user_id,
      full_name: row.full_name,
      role_label: userCandidateRoleLabel(row),
      is_responsible: Boolean(row.responsible),
    });
  }
  return { agents, users };
}

export async function loadGroupLastUserMessage(
  db: Db,
  threadId: number,
  viewerUserId: string | null = null,
): Promise<{ text: string; created_at: string; from_agent: boolean; author_name: string; mine: boolean } | null> {
  const r = await db.query<{
    text: string;
    author_kind: string;
    author_name: string;
    author_user_id: string | null;
    created_at: Date;
  }>(
    `SELECT text, author_kind, author_name, author_user_id::text AS author_user_id, created_at
       FROM ork_claim_chat_messages
      WHERE thread_id = $1 AND message_kind = 'user' ORDER BY id DESC LIMIT 1`,
    [threadId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const mine =
    row.author_kind === "human" &&
    viewerUserId != null &&
    row.author_user_id != null &&
    row.author_user_id === viewerUserId;
  return {
    text: row.text,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    from_agent: row.author_kind === "agent",
    author_name: row.author_name,
    mine,
  };
}

export async function listGroupsForClaimThreads(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
): Promise<
  Array<{
    thread_id: number;
    title: string;
    members_count: number;
    is_member: boolean;
    last_message: Awaited<ReturnType<typeof loadGroupLastUserMessage>>;
  }>
> {
  if (!(await claimChatStorageReady(pool))) return [];
  const isAdmin = isLkRoleAdmin(actor);
  let sql = `SELECT t.id::text, t.title, t.created_by_user_id::text,
                    (SELECT COUNT(*)::int FROM ork_claim_chat_thread_members m
                      WHERE m.thread_id = t.id AND m.removed_at IS NULL) AS members_count
               FROM ork_claim_chat_threads t
              WHERE t.claim_id = $1::uuid AND t.kind = 'group' AND t.deleted_at IS NULL`;
  const params: unknown[] = [claimId];
  if (!isAdmin) {
    sql += ` AND EXISTS (
      SELECT 1 FROM ork_claim_chat_thread_members hm
       WHERE hm.thread_id = t.id AND hm.member_kind = 'human' AND hm.user_id = $2::uuid AND hm.removed_at IS NULL
    )`;
    params.push(actor.userId);
  }
  sql += ` ORDER BY t.id ASC`;
  const rows = await pool.query<{ id: string; title: string; members_count: number; created_by_user_id: string | null }>(
    sql,
    params,
  );
  const out = [];
  for (const row of rows.rows) {
    const threadId = Number(row.id);
    const isMember = isAdmin ? await isActiveGroupHumanMember(pool, threadId, actor.userId) : true;
    out.push({
      thread_id: threadId,
      title: row.title,
      members_count: row.members_count,
      is_member: isMember,
      last_message: await loadGroupLastUserMessage(pool, threadId, actor.userId),
    });
  }
  return out;
}

export async function listGroupChatMessagesForLk(db: Db, threadId: number, afterId: number, actor: OrkActor) {
  const params: unknown[] = [threadId];
  let sql = `SELECT id, stage, author_kind, author_user_id::text AS author_user_id, author_name, author_role_label,
                    agent_code, text, created_at, message_kind
               FROM ork_claim_chat_messages WHERE thread_id = $1`;
  if (afterId > 0) {
    params.push(afterId);
    sql += ` AND id > $2`;
  }
  sql += ` ORDER BY id ASC LIMIT 500`;
  const r = await db.query(sql, params);
  return r.rows.map((row) => ({
    id: Number(row.id),
    stage: row.stage,
    stage_title: orkStageTitle(row.stage),
    author_kind: row.author_kind,
    author_name: row.author_name,
    author_role_label: row.author_role_label,
    agent_code: row.agent_code,
    text: row.text,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    message_kind: row.message_kind,
    mine: row.author_kind === "human" && row.author_user_id === actor.userId,
  }));
}

async function formatMemberListForSystem(db: Db, agentCodes: string[], userIds: string[]): Promise<string> {
  const catalog = await loadOrkAgentTitleCatalog(db);
  const parts: string[] = [];
  for (const c of agentCodes) parts.push(resolveOrkAgentTitle(c, catalog) ?? c);
  if (userIds.length) {
    const r = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = ANY($1::uuid[])`, [userIds]);
    for (const row of r.rows) parts.push(row.full_name);
  }
  return parts.join(", ");
}

export async function createClaimChatGroup(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ thread_id: number }> {
  if (!(await claimChatStorageReady(pool))) throw new OrkError(409, "CONFLICT", "Групповые переписки недоступны.");
  const agentCodes = normalizeCodes(body.agent_codes);
  const userIds = normalizeUserIds(body.user_ids);
  const fromAgent = typeof body.from_agent === "string" ? body.from_agent.trim() : "";
  let title = typeof body.title === "string" ? body.title.trim() : "";
  if (title.length > MAX_GROUP_TITLE) {
    throw new OrkError(422, "VALIDATION_ERROR", "Название: не больше 40 символов.");
  }

  return withClaimGroupTx(pool, claimId, actor, async (db, claim) => {
    const createFlags = computeClaimChatWriteFlags(actor, claim);
    if (!createFlags.can_write) {
      if (createFlags.cannot_write_reason === "manual") {
        throw new OrkError(409, "MANUAL_MODE", "Рекламация ведётся вручную, агент не подключён.");
      }
      if (createFlags.cannot_write_reason === "closed") {
        throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
      }
      throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    }

    if (fromAgent) {
      const toAddAgents = agentCodes.filter((c) => c !== fromAgent);
      const extraUsers = userIds.filter((id) => id !== actor.userId);
      if (!toAddAgents.length && !extraUsers.length) {
        throw new OrkError(422, "VALIDATION_ERROR", "Отметьте, кого добавить.");
      }
      await assertCanPickAgents(db, [fromAgent, ...toAddAgents]);
      await assertCanPickUsers(db, claim, userIds.filter((id) => id !== actor.userId));

      const dm = await findMyDmThreadRow(db, claimId, actor.userId, fromAgent);
      let threadId: number;
      const stage = claim.stage ?? "P1";
      const titleAgents = [fromAgent, ...toAddAgents];
      const addedUsersForMsg = userIds.filter((id) => id !== actor.userId);
      if (dm) {
        threadId = dm.id;
        if (!title) {
          const names = await resolveDisplayNamesForAutoTitle(db, titleAgents, userIds, actor.userId);
          title = buildAutoGroupTitle(names);
        }
        await db.query(
          `UPDATE ork_claim_chat_threads
              SET kind = 'group', title = $2, dm_human_user_id = NULL, dm_agent_code = NULL,
                  created_by_user_id = COALESCE(created_by_user_id, $3::uuid)
            WHERE id = $1`,
          [threadId, title, actor.userId],
        );
        await ensureHumanMember(db, threadId, actor.userId, actor.userId);
        await ensureAgentMember(db, threadId, fromAgent, actor.userId);
        for (const c of toAddAgents) await ensureAgentMember(db, threadId, c, actor.userId);
        for (const uid of userIds) if (uid !== actor.userId) await ensureHumanMember(db, threadId, uid, actor.userId);
        const addedText = await formatMemberListForSystem(db, toAddAgents, addedUsersForMsg);
        await insertGroupSystemMessage(db, {
          claimId,
          threadId,
          stage,
          actor,
          text: `Переписка стала группой, история видна всем. Добавлены: ${addedText}`,
        });
      } else {
        if (!title) {
          const names = await resolveDisplayNamesForAutoTitle(db, titleAgents, userIds, actor.userId);
          title = buildAutoGroupTitle(names);
        }
        const ins = await db.query<{ id: string }>(
          `INSERT INTO ork_claim_chat_threads (claim_id, kind, title, created_by_user_id)
           VALUES ($1::uuid, 'group', $2, $3::uuid) RETURNING id::text`,
          [claimId, title, actor.userId],
        );
        threadId = Number(ins.rows[0]!.id);
        await ensureHumanMember(db, threadId, actor.userId, actor.userId);
        await ensureAgentMember(db, threadId, fromAgent, actor.userId);
        for (const c of toAddAgents) await ensureAgentMember(db, threadId, c, actor.userId);
        for (const uid of userIds) if (uid !== actor.userId) await ensureHumanMember(db, threadId, uid, actor.userId);
        const addedText = await formatMemberListForSystem(db, toAddAgents, addedUsersForMsg);
        await insertGroupSystemMessage(db, {
          claimId,
          threadId,
          stage,
          actor,
          text: `Переписка стала группой, история видна всем. Добавлены: ${addedText}`,
        });
      }
      return { thread_id: threadId };
    }

    const extraUsers = userIds.filter((id) => id !== actor.userId);
    if (!agentCodes.length && !extraUsers.length) {
      throw new OrkError(422, "VALIDATION_ERROR", "Отметьте хотя бы одного агента или сотрудника.");
    }
    await assertCanPickAgents(db, agentCodes);
    await assertCanPickUsers(db, claim, userIds.filter((id) => id !== actor.userId));
    if (!title) {
      const names = await resolveDisplayNamesForAutoTitle(db, agentCodes, userIds, actor.userId);
      title = buildAutoGroupTitle(names);
    }
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claim_chat_threads (claim_id, kind, title, created_by_user_id)
       VALUES ($1::uuid, 'group', $2, $3::uuid) RETURNING id::text`,
      [claimId, title, actor.userId],
    );
    const threadId = Number(ins.rows[0]!.id);
    await ensureHumanMember(db, threadId, actor.userId, actor.userId);
    for (const c of agentCodes) await ensureAgentMember(db, threadId, c, actor.userId);
    for (const uid of userIds) if (uid !== actor.userId) await ensureHumanMember(db, threadId, uid, actor.userId);
    const composition = await formatMemberListForSystem(
      db,
      agentCodes,
      userIds.filter((id) => id !== actor.userId),
    );
    await insertGroupSystemMessage(db, {
      claimId,
      threadId,
      stage: claim.stage ?? "P1",
      actor,
      text: `Группа создана: ${composition}`,
    });
    return { thread_id: threadId };
  });
}

async function withClaimGroupTx<T>(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  fn: (db: PoolClient, claim: ClaimRow) => Promise<T>,
): Promise<T> {
  const { withTx } = await import("./service");
  const { assertClaimHumanMutationAllowed } = await import("./claim-lifecycle");
  return withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claimRes = await db.query<ClaimRow & { stage: string | null }>(
      `SELECT stage, current_agent_code, category, manual_by::text, closed_at, archived_at, deleted_at,
              responsible_user_id::text
         FROM ork_claims WHERE id = $1::uuid FOR UPDATE`,
      [claimId],
    );
    const claim = claimRes.rows[0];
    if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    return fn(db, claim);
  });
}

export async function patchClaimChatGroup(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  threadId: number,
  body: Record<string, unknown>,
): Promise<{ ok: true }> {
  if (!(await claimChatStorageReady(pool))) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
  const addAgents = normalizeCodes(body.add_agent_codes);
  const addUsers = normalizeUserIds(body.add_user_ids);
  const remAgents = normalizeCodes(body.remove_agent_codes);
  const remUsers = normalizeUserIds(body.remove_user_ids);
  validateGroupUserUuidList([...addUsers, ...remUsers]);
  let title = body.title === undefined ? undefined : typeof body.title === "string" ? body.title.trim() : "";
  if (title !== undefined && title.length > MAX_GROUP_TITLE) {
    throw new OrkError(422, "VALIDATION_ERROR", "Название: не больше 40 символов.");
  }

  return withClaimGroupTx(pool, claimId, actor, async (db, claim) => {
    const access = await resolveGroupThreadAccess(db, claimId, actor, threadId);
    if (!access) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
    assertGroupWriteAllowed(actor, claim, access);
    const createdBy = access.thread.created_by_user_id;
    if (createdBy && remUsers.includes(createdBy)) {
      throw new OrkError(422, "VALIDATION_ERROR", "Создателя нельзя убрать из группы.");
    }
    await assertCanPickAgents(db, addAgents);
    await assertCanPickUsers(db, claim, addUsers.filter((id) => id !== actor.userId), { threadId });

    const stage = claim.stage ?? "P1";
    const beforeTitle = access.thread.title;

    const addedAgents: string[] = [];
    for (const c of addAgents) {
      const was = await isActiveGroupAgentMember(db, threadId, c);
      await ensureAgentMember(db, threadId, c, actor.userId);
      if (!was) addedAgents.push(c);
    }
    const addedUsers: string[] = [];
    for (const uid of addUsers) {
      if (uid === createdBy) continue;
      const was = await isActiveGroupHumanMember(db, threadId, uid);
      await ensureHumanMember(db, threadId, uid, actor.userId);
      if (!was) addedUsers.push(uid);
    }

    const removedAgents: string[] = [];
    for (const c of remAgents) {
      if (createdBy && c === "") continue;
      const r = await db.query(
        `UPDATE ork_claim_chat_thread_members SET removed_at = NOW()
          WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL RETURNING id`,
        [threadId, c],
      );
      if ((r.rowCount ?? 0) > 0) removedAgents.push(c);
    }
    const removedUsers: string[] = [];
    for (const uid of remUsers) {
      if (createdBy && uid === createdBy) continue;
      const r = await db.query(
        `UPDATE ork_claim_chat_thread_members SET removed_at = NOW()
          WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL RETURNING id`,
        [threadId, uid],
      );
      if ((r.rowCount ?? 0) > 0) removedUsers.push(uid);
    }

    if (addedAgents.length || addedUsers.length) {
      const text = await formatMemberListForSystem(db, addedAgents, addedUsers);
      await insertGroupSystemMessage(db, {
        claimId,
        threadId,
        stage,
        actor,
        text: `Добавлены: ${text}`,
      });
    }
    if (removedAgents.length || removedUsers.length) {
      const text = await formatMemberListForSystem(db, removedAgents, removedUsers);
      await insertGroupSystemMessage(db, {
        claimId,
        threadId,
        stage,
        actor,
        text: `Убраны: ${text}`,
      });
    }
    if (title !== undefined) {
      let nextTitle = title;
      if (nextTitle === "") {
        nextTitle = await autoTitleFromThreadMembers(db, threadId, createdBy);
      }
      if (nextTitle !== beforeTitle) {
        await db.query(`UPDATE ork_claim_chat_threads SET title = $2 WHERE id = $1`, [threadId, nextTitle]);
      }
    }
    await assertGroupKeepsExtraParticipant(db, threadId, createdBy);
    return { ok: true as const };
  });
}

export async function deleteClaimChatGroup(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  threadId: number,
): Promise<{ ok: true }> {
  if (!(await claimChatStorageReady(pool))) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
  return withClaimGroupTx(pool, claimId, actor, async (db, claim) => {
    const access = await resolveGroupThreadAccess(db, claimId, actor, threadId);
    if (!access) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
    const isCreator = access.thread.created_by_user_id === actor.userId;
    if (!isCreator && !isLkRoleAdmin(actor)) {
      throw new OrkError(403, "FORBIDDEN", "Удалить группу может создатель или администратор.");
    }
    await db.query(`UPDATE ork_claim_chat_threads SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL`, [threadId]);
    return { ok: true as const };
  });
}

export async function loadActiveGroupAgentMembers(db: Db, threadId: number): Promise<string[]> {
  const active = await loadActiveOrkAgentCodeSet(db);
  const r = await db.query<{ agent_code: string }>(
    `SELECT agent_code FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'agent' AND removed_at IS NULL AND agent_code IS NOT NULL`,
    [threadId],
  );
  return r.rows.map((x) => x.agent_code).filter((c) => active.has(c));
}

export async function resolveGroupNotifyHuman(
  db: Db,
  threadId: number,
  replyToId: number | null,
  createdBy: string | null,
): Promise<string | null> {
  if (replyToId) {
    const ref = await db.query<{ author_user_id: string | null; message_kind: string }>(
      `SELECT author_user_id::text, message_kind FROM ork_claim_chat_messages WHERE id = $1 AND thread_id = $2`,
      [replyToId, threadId],
    );
    const row = ref.rows[0];
    if (row?.author_user_id && row.message_kind === "user") {
      if (await isActiveGroupHumanMember(db, threadId, row.author_user_id)) return row.author_user_id;
    }
  }
  const last = await db.query<{ author_user_id: string | null }>(
    `SELECT m.author_user_id::text
       FROM ork_claim_chat_messages m
      WHERE m.thread_id = $1 AND m.author_kind = 'human' AND m.message_kind = 'user'
        AND EXISTS (
          SELECT 1 FROM ork_claim_chat_thread_members hm
           WHERE hm.thread_id = $1 AND hm.member_kind = 'human' AND hm.user_id = m.author_user_id AND hm.removed_at IS NULL
        )
      ORDER BY m.id DESC LIMIT 1`,
    [threadId],
  );
  const uid = last.rows[0]?.author_user_id ?? null;
  if (uid) return uid;
  if (createdBy && (await isActiveGroupHumanMember(db, threadId, createdBy))) return createdBy;
  return null;
}

export async function loadGroupUserMessageHistory(db: Db, threadId: number, beforeId: number) {
  const history = await db.query(
    `SELECT id, author_kind, author_name, text, created_at FROM ork_claim_chat_messages
      WHERE thread_id = $1 AND id < $2 AND message_kind = 'user' ORDER BY id DESC LIMIT 10`,
    [threadId, beforeId],
  );
  return history.rows.reverse().map((h) => ({
    id: Number(h.id),
    author_kind: h.author_kind,
    author_name: h.author_name,
    text: h.text,
    created_at: h.created_at instanceof Date ? toMskIso(h.created_at) : String(h.created_at),
  }));
}

export async function findThreadKindById(
  db: Db,
  claimId: string,
  threadId: number,
): Promise<"common" | "dm" | "group" | null> {
  const row = await loadThreadRow(db, claimId, threadId);
  if (!row || row.deleted_at) return null;
  if (row.kind === "common" || row.kind === "dm" || row.kind === "group") return row.kind;
  return null;
}