import type { Pool, PoolClient } from "pg";
import type { OrkActor } from "./access";
import { OrkError } from "./errors";
import { claimChatStorageReady, ensureCommonThread } from "./claim-chat-common-thread";
import {
  assertCanPickAgents,
  assertCanPickUsers,
  insertGroupSystemMessage,
  userCandidateRoleLabel,
  validateGroupUserUuidList,
} from "./claim-chat-groups";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { resolveOrkAgentTitle } from "./stage-catalog";
import type { OrkRole } from "./format";
import {
  loadActiveOrkAgentCodeSet,
  computeClaimChatWriteFlags,
  chatEventThreadPayload,
  formatChatHistoryRow,
  resolveStageLeaderAgentCode,
} from "./claim-chat-dm";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { claimLkUrl, withTx } from "./service";
import { computeClaimIntake } from "./claim-intake";
import { loadClaimIntakeSource } from "./claim-intake-load";
import { assertClaimHumanMutationAllowed } from "./claim-lifecycle";

type Db = Pool | PoolClient;

type ClaimRow = {
  b24_task_id: string;
  claim_no: string;
  test_mode: boolean;
  stage: string | null;
  current_agent_code: string | null;
  category: string | null;
  manual_by: string | null;
  closed_at: Date | null;
  archived_at: Date | null;
  deleted_at: Date | null;
  responsible_user_id: string | null;
};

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

/** Агенты общей группы: ведущий, ход работы, сообщения только в общей. */
export async function loadComputedCommonAgentCodes(
  db: Db,
  claimId: string,
  claim: { stage: string | null; current_agent_code: string | null; category?: string | null },
): Promise<{ codes: Set<string>; leaderCode: string }> {
  const active = await loadActiveOrkAgentCodeSet(db);
  const leaderCode = await resolveStageLeaderAgentCode(db, claim);
  const codes = new Set<string>();
  if (active.has(leaderCode)) codes.add(leaderCode);

  const fromEvents = await db.query<{ code: string }>(
    `SELECT DISTINCT agent_code AS code FROM ork_claim_events
      WHERE claim_id = $1::uuid AND kind = 'agent_log' AND agent_code IS NOT NULL AND char_length(agent_code) > 0`,
    [claimId],
  );
  for (const row of fromEvents.rows) {
    if (active.has(row.code)) codes.add(row.code);
  }

  const fromChat = await db.query<{ code: string }>(
    `SELECT DISTINCT m.agent_code AS code
       FROM ork_claim_chat_messages m
       JOIN ork_claim_chat_threads t ON t.id = m.thread_id
      WHERE m.claim_id = $1::uuid AND m.agent_code IS NOT NULL AND char_length(m.agent_code) > 0
        AND t.kind = 'common' AND t.deleted_at IS NULL
        AND COALESCE(m.message_kind, 'user') = 'user'`,
    [claimId],
  );
  for (const row of fromChat.rows) {
    if (active.has(row.code)) codes.add(row.code);
  }

  return { codes, leaderCode };
}

export async function loadComputedCommonHumanUserIds(
  db: Db,
  claimId: string,
  responsibleUserId: string | null,
): Promise<Set<string>> {
  const ids = new Set<string>();
  if (responsibleUserId) ids.add(responsibleUserId);
  const writers = await db.query<{ user_id: string }>(
    `SELECT DISTINCT m.author_user_id::text AS user_id
       FROM ork_claim_chat_messages m
       JOIN ork_claim_chat_threads t ON t.id = m.thread_id
      WHERE m.claim_id = $1::uuid AND m.author_kind = 'human' AND m.author_user_id IS NOT NULL
        AND t.kind = 'common' AND t.deleted_at IS NULL
        AND COALESCE(m.message_kind, 'user') = 'user'`,
    [claimId],
  );
  for (const row of writers.rows) if (row.user_id) ids.add(row.user_id);
  return ids;
}

export async function loadManualCommonAgentCodes(db: Db, claimId: string): Promise<Set<string>> {
  const active = await loadActiveOrkAgentCodeSet(db);
  const r = await db.query<{ code: string }>(
    `SELECT DISTINCT m.agent_code AS code
       FROM ork_claim_chat_thread_members m
       JOIN ork_claim_chat_threads t ON t.id = m.thread_id
      WHERE t.claim_id = $1::uuid AND t.kind = 'common' AND t.deleted_at IS NULL
        AND m.member_kind = 'agent' AND m.manual_common = TRUE AND m.removed_at IS NULL AND m.agent_code IS NOT NULL`,
    [claimId],
  );
  const out = new Set<string>();
  for (const row of r.rows) if (active.has(row.code)) out.add(row.code);
  return out;
}

async function loadManualCommonHumanUserIds(db: Db, threadId: number): Promise<Set<string>> {
  const r = await db.query<{ user_id: string }>(
    `SELECT user_id::text AS user_id FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'human' AND manual_common = TRUE
        AND removed_at IS NULL AND user_id IS NOT NULL`,
    [threadId],
  );
  return new Set(r.rows.map((x) => x.user_id));
}

async function isActiveCommonAgentMember(db: Db, threadId: number, agentCode: string): Promise<boolean> {
  const r = await db.query<{ ok: string }>(
    `SELECT 1::text AS ok FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL LIMIT 1`,
    [threadId, agentCode],
  );
  return Boolean(r.rows[0]);
}

async function isActiveCommonHumanMember(db: Db, threadId: number, userId: string): Promise<boolean> {
  const r = await db.query<{ ok: string }>(
    `SELECT 1::text AS ok FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL LIMIT 1`,
    [threadId, userId],
  );
  return Boolean(r.rows[0]);
}

async function formatMemberListForSystem(db: Db, agentCodes: string[], userIds: string[]): Promise<string> {
  const catalog = await loadOrkAgentTitleCatalog(db);
  const parts: string[] = [];
  for (const c of agentCodes) parts.push(resolveOrkAgentTitle(c, catalog) ?? c);
  if (userIds.length) {
    const r = await db.query<{ id: string; full_name: string }>(
      `SELECT id::text, full_name FROM users WHERE id = ANY($1::uuid[])`,
      [userIds],
    );
    const byId = new Map(r.rows.map((x) => [x.id, x.full_name]));
    for (const id of userIds) {
      const name = byId.get(id);
      if (name) parts.push(name);
    }
  }
  return parts.join(", ");
}

async function loadUserMetaMap(
  db: Db,
  claimId: string,
  userIds: string[],
): Promise<Map<string, { full_name: string; role_label: string; is_responsible: boolean }>> {
  if (!userIds.length) return new Map();
  const r = await db.query<{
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
      WHERE c.id = $1::uuid AND u.id = ANY($2::uuid[])`,
    [claimId, userIds],
  );
  const map = new Map<string, { full_name: string; role_label: string; is_responsible: boolean }>();
  for (const row of r.rows) {
    const roleLabel = userCandidateRoleLabel(row) || row.full_name;
    map.set(row.user_id, {
      full_name: row.full_name,
      role_label: roleLabel,
      is_responsible: Boolean(row.responsible),
    });
  }
  return map;
}

export async function listCommonChatMembersForLk(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  claim: ClaimRow,
): Promise<{
  agents: Array<{ code: string; title: string; leads_stage: boolean; removable: boolean }>;
  users: Array<{ user_id: string; full_name: string; role_label: string; is_responsible: boolean; removable: boolean }>;
  can_edit: boolean;
}> {
  if (!(await claimChatStorageReady(pool))) {
    return { agents: [], users: [], can_edit: false };
  }
  const threadId = await ensureCommonThread(pool, claimId);
  const { codes: computedAgents, leaderCode } = await loadComputedCommonAgentCodes(pool, claimId, claim);
  const computedHumans = await loadComputedCommonHumanUserIds(pool, claimId, claim.responsible_user_id);
  const manualAgents = await loadManualCommonAgentCodes(pool, claimId);
  const manualHumans = await loadManualCommonHumanUserIds(pool, threadId);
  const writeFlags = computeClaimChatWriteFlags(actor, claim);

  const catalog = await loadOrkAgentTitleCatalog(pool);
  const allAgentCodes = [...new Set([...computedAgents, ...manualAgents])].sort((a, b) => {
    const ta = resolveOrkAgentTitle(a, catalog) ?? a;
    const tb = resolveOrkAgentTitle(b, catalog) ?? b;
    return ta.localeCompare(tb, "ru");
  });
  const agents = allAgentCodes.map((code) => ({
    code,
    title: resolveOrkAgentTitle(code, catalog) ?? code,
    leads_stage: code === leaderCode,
    removable: manualAgents.has(code) && !computedAgents.has(code),
  }));

  const allUserIds = [...new Set([...computedHumans, ...manualHumans])];
  const labels = await loadUserMetaMap(pool, claimId, allUserIds);
  const users = allUserIds.map((userId) => {
    const meta = labels.get(userId);
    const fullName = meta?.full_name ?? "";
    const roleLabel = (meta?.role_label ?? "").trim() || fullName || "сотрудник";
    return {
      user_id: userId,
      full_name: fullName,
      role_label: roleLabel,
      is_responsible: meta?.is_responsible ?? claim.responsible_user_id === userId,
      removable: manualHumans.has(userId) && !computedHumans.has(userId),
    };
  });

  return { agents, users, can_edit: writeFlags.can_write };
}

async function ensureManualAgentMember(
  db: Db,
  threadId: number,
  agentCode: string,
  addedBy: string,
): Promise<{ newMembership: boolean; memberId: number }> {
  const active = await db.query<{ id: string }>(
    `SELECT id::text FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL LIMIT 1`,
    [threadId, agentCode],
  );
  if (active.rows[0]) {
    return { newMembership: false, memberId: Number(active.rows[0].id) };
  }

  const revived = await db.query<{ id: string }>(
    `UPDATE ork_claim_chat_thread_members
        SET removed_at = NULL, manual_common = TRUE, added_by_user_id = $3::uuid, added_at = NOW()
      WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NOT NULL
      RETURNING id::text`,
    [threadId, agentCode, addedBy],
  );
  if (revived.rows[0]) {
    return { newMembership: true, memberId: Number(revived.rows[0].id) };
  }

  const ins = await db.query<{ id: string }>(
    `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, agent_code, manual_common, added_by_user_id)
     VALUES ($1, 'agent', $2, TRUE, $3::uuid)
     RETURNING id::text`,
    [threadId, agentCode, addedBy],
  );
  return { newMembership: true, memberId: Number(ins.rows[0]!.id) };
}

async function ensureManualHumanMember(db: Db, threadId: number, userId: string, addedBy: string): Promise<boolean> {
  if (await isActiveCommonHumanMember(db, threadId, userId)) return false;
  await db.query(
    `UPDATE ork_claim_chat_thread_members
        SET removed_at = NULL, manual_common = TRUE, added_by_user_id = $3::uuid, added_at = NOW()
      WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NOT NULL`,
    [threadId, userId, addedBy],
  );
  await db.query(
    `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, user_id, manual_common, added_by_user_id)
     SELECT $1, 'human', $2::uuid, TRUE, $3::uuid
      WHERE NOT EXISTS (
        SELECT 1 FROM ork_claim_chat_thread_members
         WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL
      )`,
    [threadId, userId, addedBy],
  );
  return true;
}

async function loadCommonUserMessageHistory(db: Db, threadId: number) {
  const history = await db.query(
    `SELECT id, author_kind, author_name, text, created_at FROM ork_claim_chat_messages
      WHERE thread_id = $1 AND COALESCE(message_kind, 'user') = 'user' ORDER BY id DESC LIMIT 10`,
    [threadId],
  );
  return history.rows.reverse().map((h) => formatChatHistoryRow(h));
}

async function enqueueCommonChatJoined(
  db: Db,
  claim: ClaimRow,
  claimId: string,
  threadId: number,
  agentCode: string,
  memberId: number,
): Promise<number | null> {
  const addedAt = await db.query<{ added_at: Date }>(
    `SELECT added_at FROM ork_claim_chat_thread_members WHERE id = $1`,
    [memberId],
  );
  const addedKey =
    addedAt.rows[0]?.added_at instanceof Date
      ? addedAt.rows[0].added_at.toISOString()
      : String(addedAt.rows[0]?.added_at ?? memberId);
  const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
  const stage = claim.stage ?? "P1";
  const history = await loadCommonUserMessageHistory(db, threadId);
  return enqueueAgentEvent(
    db,
    buildDeliveryId("chat_joined", claimId, agentCode, memberId, addedKey),
    "claim.chat_joined",
    {
      event: "claim.chat_joined",
      claim_b24_task_id: Number(claim.b24_task_id),
      claim_no: claim.claim_no,
      claim_id: claimId,
      lk_url: claimLkUrl(claimId),
      test_mode: claim.test_mode,
      stage,
      agent_code: agentCode,
      thread: chatEventThreadPayload(threadId, "common"),
      history,
      intake: { missing: intake.missing },
    },
  );
}

export async function patchCommonChatMembers(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ ok: true }> {
  const addAgents = normalizeCodes(body.add_agent_codes);
  const addUsers = normalizeUserIds(body.add_user_ids);
  const remAgents = normalizeCodes(body.remove_agent_codes);
  const remUsers = normalizeUserIds(body.remove_user_ids);
  validateGroupUserUuidList([...addUsers, ...remUsers]);

  for (const code of addAgents) {
    if (remAgents.includes(code)) {
      throw new OrkError(
        422,
        "VALIDATION_ERROR",
        "Нельзя одновременно добавить и убрать одного и того же участника.",
      );
    }
  }
  for (const uid of addUsers) {
    if (remUsers.includes(uid)) {
      throw new OrkError(
        422,
        "VALIDATION_ERROR",
        "Нельзя одновременно добавить и убрать одного и того же участника.",
      );
    }
  }

  const outboxIds: number[] = [];

  await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claimRes = await db.query<ClaimRow>(
      `SELECT b24_task_id::text, claim_no, test_mode, stage, current_agent_code, category, manual_by::text,
              closed_at, archived_at, deleted_at, responsible_user_id::text
         FROM ork_claims WHERE id = $1::uuid FOR UPDATE`,
      [claimId],
    );
    const claim = claimRes.rows[0];
    if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (!(await claimChatStorageReady(db))) {
      throw new OrkError(409, "CONFLICT", "Состав общей группы недоступен.");
    }

    const writeFlags = computeClaimChatWriteFlags(actor, claim);
    if (!writeFlags.can_write) {
      if (writeFlags.cannot_write_reason === "manual") {
        throw new OrkError(409, "MANUAL_MODE", "Рекламация ведётся вручную, агент не подключён.");
      }
      if (writeFlags.cannot_write_reason === "closed") {
        throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
      }
      throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    }

    const threadId = await ensureCommonThread(db, claimId);
    const { codes: computedAgents } = await loadComputedCommonAgentCodes(db, claimId, claim);
    const computedHumans = await loadComputedCommonHumanUserIds(db, claimId, claim.responsible_user_id);

    for (const uid of remUsers) {
      if (computedHumans.has(uid)) {
        throw new OrkError(422, "VALIDATION_ERROR", "Этого участника убрать нельзя.");
      }
    }

    const agentsToValidate: string[] = [];
    for (const code of addAgents) {
      if (computedAgents.has(code)) continue;
      if (await isActiveCommonAgentMember(db, threadId, code)) continue;
      agentsToValidate.push(code);
    }
    await assertCanPickAgents(db, agentsToValidate);

    const usersToValidate: string[] = [];
    for (const uid of addUsers) {
      if (computedHumans.has(uid)) continue;
      if (await isActiveCommonHumanMember(db, threadId, uid)) continue;
      usersToValidate.push(uid);
    }
    await assertCanPickUsers(db, claim, usersToValidate, { threadId });

    const stage = claim.stage ?? "P1";
    const addedAgents: string[] = [];
    for (const code of addAgents) {
      const already =
        computedAgents.has(code) || (await isActiveCommonAgentMember(db, threadId, code));
      if (already) continue;
      const { newMembership, memberId } = await ensureManualAgentMember(db, threadId, code, actor.userId);
      if (newMembership) {
        addedAgents.push(code);
        const oid = await enqueueCommonChatJoined(db, claim, claimId, threadId, code, memberId);
        if (oid != null) outboxIds.push(oid);
      }
    }

    const addedUsers: string[] = [];
    for (const uid of addUsers) {
      if (computedHumans.has(uid) || (await isActiveCommonHumanMember(db, threadId, uid))) continue;
      if (await ensureManualHumanMember(db, threadId, uid, actor.userId)) addedUsers.push(uid);
    }

    const removedAgents: string[] = [];
    for (const code of remAgents) {
      if (computedAgents.has(code)) {
        throw new OrkError(422, "VALIDATION_ERROR", "Этого участника убрать нельзя.");
      }
      const r = await db.query(
        `UPDATE ork_claim_chat_thread_members SET removed_at = NOW()
          WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2
            AND manual_common = TRUE AND removed_at IS NULL`,
        [threadId, code],
      );
      if ((r.rowCount ?? 0) > 0) removedAgents.push(code);
    }

    const removedUsers: string[] = [];
    for (const uid of remUsers) {
      if (computedHumans.has(uid)) {
        throw new OrkError(422, "VALIDATION_ERROR", "Этого участника убрать нельзя.");
      }
      const r = await db.query(
        `UPDATE ork_claim_chat_thread_members SET removed_at = NOW()
          WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid
            AND manual_common = TRUE AND removed_at IS NULL`,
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
  });

  for (const oid of outboxIds) deliverSoon(pool, oid);
  return { ok: true };
}

export type CommonMemberFeedItem = {
  id: string;
  type: "system";
  agent_title: null;
  actor: string | null;
  text: string;
  created_at: string;
};

export async function loadCommonMemberSystemFeedItems(db: Db, claimId: string): Promise<CommonMemberFeedItem[]> {
  if (!(await claimChatStorageReady(db))) return [];
  const r = await db.query<{
    id: string;
    text: string;
    author_name: string;
    created_at: Date;
  }>(
    `SELECT m.id::text, m.text, m.author_name, m.created_at
       FROM ork_claim_chat_messages m
       JOIN ork_claim_chat_threads t ON t.id = m.thread_id
      WHERE m.claim_id = $1::uuid AND t.kind = 'common' AND m.message_kind = 'system'
        AND (m.text LIKE 'Добавлены:%' OR m.text LIKE 'Убраны:%')
      ORDER BY m.created_at ASC, m.id ASC`,
    [claimId],
  );
  return r.rows.map((row) => ({
    id: `common-member:${row.id}`,
    type: "system" as const,
    agent_title: null,
    actor: row.author_name || null,
    text: row.text,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));
}