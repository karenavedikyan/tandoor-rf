import type { Pool, PoolClient } from "pg";
import type { OrkActor } from "./access";
import { canActOnClaimIntake } from "./claim-intake-access";
import { OrkError } from "./errors";
import { claimChatStorageReady } from "./claim-chat-common-thread";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { orkStageTitle, resolveOrkAgentTitle, defaultAgentCodeForStage } from "./stage-catalog";
import { toMskIso } from "./format";

type Db = Pool | PoolClient;

export type DmThreadRow = {
  id: number;
  claim_id: string;
  dm_human_user_id: string;
  dm_agent_code: string;
};

export function isLkRoleAdmin(actor: OrkActor): boolean {
  return actor.lkRole === "admin";
}

export async function loadActiveOrkAgentCodeSet(db: Db): Promise<Set<string>> {
  const r = await db.query<{ code: string }>(
    `SELECT code FROM ork_agents WHERE section = 'ork' AND active`,
  );
  return new Set(r.rows.map((row) => row.code));
}

export async function resolveStageLeaderAgentCode(
  db: Db,
  claim: { stage: string | null; current_agent_code: string | null; category?: string | null },
): Promise<string> {
  const trimmed = (claim.current_agent_code && String(claim.current_agent_code).trim()) || "";
  if (trimmed) return trimmed;
  return defaultAgentCodeForStage(claim.stage, claim.category ?? null) || "coordinator";
}

/** Агенты рекламации: ведущий этап и работавшие (ход работы или сообщения с кодом), только active. */
export async function loadClaimDmAgentCodes(
  db: Db,
  claimId: string,
  claim: { stage: string | null; current_agent_code: string | null; category?: string | null },
): Promise<{ codes: string[]; leaderCode: string }> {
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
       LEFT JOIN ork_claim_chat_threads t ON t.id = m.thread_id
      WHERE m.claim_id = $1::uuid AND m.agent_code IS NOT NULL AND char_length(m.agent_code) > 0
        AND (
          m.thread_id IS NULL
          OR (t.kind = 'common' AND t.deleted_at IS NULL)
        )`,
    [claimId],
  );
  for (const row of fromChat.rows) {
    if (active.has(row.code)) codes.add(row.code);
  }

  if (await claimChatStorageReady(db)) {
    const { loadManualCommonAgentCodes } = await import("./claim-chat-common-members");
    for (const code of await loadManualCommonAgentCodes(db, claimId)) {
      codes.add(code);
    }
  }

  const catalog = await loadOrkAgentTitleCatalog(db);
  const sorted = [...codes].sort((a, b) => {
    const ta = resolveOrkAgentTitle(a, catalog) ?? a;
    const tb = resolveOrkAgentTitle(b, catalog) ?? b;
    return ta.localeCompare(tb, "ru");
  });
  return { codes: sorted, leaderCode };
}

/** Коды агентов, с которыми у сотрудника уже есть личная переписка (в т.ч. если агент стал неактивным). */
export async function loadMyDmAgentCodes(db: Db, claimId: string, humanUserId: string): Promise<string[]> {
  const r = await db.query<{ code: string }>(
    `SELECT DISTINCT dm_agent_code AS code
       FROM ork_claim_chat_threads
      WHERE claim_id = $1::uuid AND kind = 'dm' AND deleted_at IS NULL AND dm_human_user_id = $2::uuid
      ORDER BY code`,
    [claimId, humanUserId],
  );
  return r.rows.map((row) => row.code);
}

export async function isAgentEligibleOnClaim(
  db: Db,
  claimId: string,
  claim: { stage: string | null; current_agent_code: string | null; category?: string | null },
  agentCode: string,
  forHumanUserId?: string | null,
): Promise<boolean> {
  const code = agentCode.trim();
  if (!code) return false;
  const active = await loadActiveOrkAgentCodeSet(db);
  if (!active.has(code)) return false;
  const { codes } = await loadClaimDmAgentCodes(db, claimId, claim);
  if (codes.includes(code)) return true;
  if (forHumanUserId) {
    const { loadMyGroupAgentCodes } = await import("./claim-chat-groups");
    const groupCodes = await loadMyGroupAgentCodes(db, claimId, forHumanUserId);
    return groupCodes.includes(code);
  }
  return false;
}

export async function assertAgentEligibleOnClaim(
  db: Db,
  claimId: string,
  claim: { stage: string | null; current_agent_code: string | null; category?: string | null },
  agentCode: string,
  forHumanUserId?: string | null,
): Promise<void> {
  if (!(await isAgentEligibleOnClaim(db, claimId, claim, agentCode, forHumanUserId))) {
    throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
  }
}

export async function findMyDmThreadRow(
  db: Db,
  claimId: string,
  humanUserId: string,
  agentCode: string,
): Promise<DmThreadRow | null> {
  const r = await db.query<DmThreadRow & { id: string }>(
    `SELECT id::text, claim_id::text, dm_human_user_id::text, dm_agent_code
       FROM ork_claim_chat_threads
      WHERE claim_id = $1::uuid AND kind = 'dm' AND deleted_at IS NULL
        AND dm_human_user_id = $2::uuid AND dm_agent_code = $3
      LIMIT 1`,
    [claimId, humanUserId, agentCode],
  );
  const row = r.rows[0];
  if (!row) return null;
  return { id: Number(row.id), claim_id: row.claim_id, dm_human_user_id: row.dm_human_user_id, dm_agent_code: row.dm_agent_code };
}

async function findDmThreadById(db: Db, claimId: string, threadId: number): Promise<DmThreadRow | null> {
  const r = await db.query<{ id: string; claim_id: string; dm_human_user_id: string; dm_agent_code: string }>(
    `SELECT id::text, claim_id::text, dm_human_user_id::text, dm_agent_code
       FROM ork_claim_chat_threads
      WHERE id = $1 AND claim_id = $2::uuid AND kind = 'dm' AND deleted_at IS NULL`,
    [threadId, claimId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    claim_id: row.claim_id,
    dm_human_user_id: row.dm_human_user_id,
    dm_agent_code: row.dm_agent_code,
  };
}

export type DmAccessMode = "owner_rw" | "owner_ro" | "admin_ro";

export async function resolveDmThreadAccess(
  db: Db,
  claimId: string,
  actor: OrkActor,
  input: { agentCode?: string | null; threadId?: number | null },
): Promise<{ thread: DmThreadRow | null; mode: DmAccessMode; agentCode: string }> {
  if (!(await claimChatStorageReady(db))) {
    throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
  }
  let thread: DmThreadRow | null = null;
  let agentCode = (input.agentCode ?? "").trim();

  if (input.threadId != null && Number.isFinite(input.threadId) && input.threadId! > 0) {
    thread = await findDmThreadById(db, claimId, Math.floor(input.threadId!));
    if (!thread) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
    agentCode = thread.dm_agent_code;
    if (thread.dm_human_user_id === actor.userId) {
      return { thread, mode: "owner_rw", agentCode };
    }
    if (isLkRoleAdmin(actor)) {
      return { thread, mode: "admin_ro", agentCode };
    }
    throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
  }

  if (!agentCode) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
  thread = await findMyDmThreadRow(db, claimId, actor.userId, agentCode);
  return { thread, mode: "owner_rw", agentCode };
}

export async function ensureDmThread(
  db: Db,
  claimId: string,
  actor: OrkActor,
  agentCode: string,
): Promise<number> {
  const existing = await findMyDmThreadRow(db, claimId, actor.userId, agentCode);
  if (existing) return existing.id;
  const ins = await db.query<{ id: string }>(
    `INSERT INTO ork_claim_chat_threads (claim_id, kind, dm_human_user_id, dm_agent_code, created_by_user_id)
     VALUES ($1::uuid, 'dm', $2::uuid, $3, $2::uuid)
     RETURNING id::text`,
    [claimId, actor.userId, agentCode],
  );
  const threadId = Number(ins.rows[0]!.id);
  await db.query(
    `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, user_id)
     SELECT $1, 'human', $2::uuid
      WHERE NOT EXISTS (
        SELECT 1 FROM ork_claim_chat_thread_members
         WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL
      )`,
    [threadId, actor.userId],
  );
  await db.query(
    `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, agent_code)
     SELECT $1, 'agent', $2
      WHERE NOT EXISTS (
        SELECT 1 FROM ork_claim_chat_thread_members
         WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL
      )`,
    [threadId, agentCode],
  );
  return threadId;
}

export function computeClaimChatWriteFlags(
  actor: OrkActor,
  claim: {
    manual_by: string | null;
    closed_at: Date | null;
    archived_at: Date | null;
    deleted_at: Date | null;
    responsible_user_id: string | null;
  },
): { can_write: boolean; cannot_write_reason: "closed" | "archived" | "manual" | "no_right" | null } {
  let cannot_write_reason: "closed" | "archived" | "manual" | "no_right" | null = null;
  let can_write = false;
  if (claim.manual_by) cannot_write_reason = "manual";
  else if (claim.deleted_at) cannot_write_reason = "closed";
  else if (claim.archived_at) cannot_write_reason = "archived";
  else if (claim.closed_at) cannot_write_reason = "closed";
  else if (canActOnClaimIntake(actor, claim)) can_write = true;
  else cannot_write_reason = "no_right";
  return { can_write, cannot_write_reason };
}

export async function loadDmLastMessage(
  db: Db,
  threadId: number | null,
): Promise<{ text: string; created_at: string; from_agent: boolean } | null> {
  if (threadId == null) return null;
  const r = await db.query<{ text: string; author_kind: string; created_at: Date }>(
    `SELECT text, author_kind, created_at FROM ork_claim_chat_messages
      WHERE thread_id = $1 ORDER BY id DESC LIMIT 1`,
    [threadId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    text: row.text,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    from_agent: row.author_kind === "agent",
  };
}

export async function listClaimChatThreadsForLk(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  claim: {
    stage: string | null;
    current_agent_code: string | null;
    category: string | null;
    manual_by: string | null;
    closed_at: Date | null;
    archived_at: Date | null;
    deleted_at: Date | null;
    responsible_user_id: string | null;
  },
) {
  if (!(await claimChatStorageReady(pool))) {
    return { agents: [], foreign_dms: undefined, groups: [] };
  }
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const { codes: claimCodes, leaderCode } = await loadClaimDmAgentCodes(pool, claimId, claim);
  const myDmCodes = await loadMyDmAgentCodes(pool, claimId, actor.userId);
  const { loadMyGroupAgentCodes } = await import("./claim-chat-groups");
  const myGroupAgentCodes = await loadMyGroupAgentCodes(pool, claimId, actor.userId);
  const writeFlags = computeClaimChatWriteFlags(actor, claim);
  const codeSet = writeFlags.can_write
    ? new Set<string>([...claimCodes, ...myDmCodes, ...myGroupAgentCodes])
    : new Set<string>([...myDmCodes, ...myGroupAgentCodes]);
  const codes = [...codeSet].sort((a, b) => {
    const ta = resolveOrkAgentTitle(a, catalog) ?? a;
    const tb = resolveOrkAgentTitle(b, catalog) ?? b;
    return ta.localeCompare(tb, "ru");
  });
  const stageTitle = orkStageTitle(claim.stage);
  const agents: Array<{
    code: string;
    title: string;
    leads_stage: boolean;
    stage_title: string | null;
    thread_id: number | null;
    last_message: { text: string; created_at: string; from_agent: boolean } | null;
  }> = [];

  for (const code of codes) {
    const thread = await findMyDmThreadRow(pool, claimId, actor.userId, code);
    agents.push({
      code,
      title: resolveOrkAgentTitle(code, catalog) ?? code,
      leads_stage: code === leaderCode,
      stage_title: code === leaderCode ? stageTitle : null,
      thread_id: thread?.id ?? null,
      last_message: await loadDmLastMessage(pool, thread?.id ?? null),
    });
  }

  let foreign_dms: Array<{
    thread_id: number;
    agent_code: string;
    agent_title: string;
    user_name: string;
    last_message: { text: string; created_at: string; from_agent: boolean } | null;
  }> | undefined;

  if (isLkRoleAdmin(actor)) {
    const rows = await pool.query<{ id: string; agent_code: string; user_name: string }>(
      `SELECT t.id::text, t.dm_agent_code AS agent_code, u.full_name AS user_name
         FROM ork_claim_chat_threads t
         JOIN users u ON u.id = t.dm_human_user_id
        WHERE t.claim_id = $1::uuid AND t.kind = 'dm' AND t.deleted_at IS NULL
          AND t.dm_human_user_id IS DISTINCT FROM $2::uuid
        ORDER BY t.id ASC`,
      [claimId, actor.userId],
    );
    foreign_dms = [];
    for (const row of rows.rows) {
      foreign_dms.push({
        thread_id: Number(row.id),
        agent_code: row.agent_code,
        agent_title: resolveOrkAgentTitle(row.agent_code, catalog) ?? row.agent_code,
        user_name: row.user_name,
        last_message: await loadDmLastMessage(pool, Number(row.id)),
      });
    }
  }

  const { listGroupsForClaimThreads } = await import("./claim-chat-groups");
  const groups = await listGroupsForClaimThreads(pool, claimId, actor);
  return { agents, foreign_dms, groups };
}

export async function listDmChatMessages(
  db: Db,
  threadId: number,
  afterId: number,
  actor: OrkActor,
): Promise<
  Array<{
    id: number;
    stage: string;
    stage_title: string;
    author_kind: string;
    author_name: string;
    author_role_label: string;
    agent_code: string | null;
    text: string;
    created_at: string;
    mine: boolean;
  }>
> {
  const params: unknown[] = [threadId];
  let sql = `SELECT id, stage, author_kind, author_user_id::text AS author_user_id, author_name, author_role_label,
                    agent_code, text, created_at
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
    mine: row.author_kind === "human" && row.author_user_id === actor.userId,
  }));
}

export async function resolveAgentDmThread(
  db: Db,
  claimId: string,
  agentCode: string,
  threadIdRaw: number | null | undefined,
  replyToRaw: number | null | undefined,
): Promise<{ threadId: number; kind: "dm" | "common" | "group" }> {
  const storageReady = await claimChatStorageReady(db);
  if (!storageReady) throw new OrkError(500, "INTERNAL", "Хранилище чата не готово.");

  const threadId =
    threadIdRaw != null && Number.isFinite(threadIdRaw) && threadIdRaw > 0 ? Math.floor(threadIdRaw) : null;

  if (threadId != null) {
    const meta = await db.query<{ kind: string; dm_agent_code: string | null; deleted_at: Date | null }>(
      `SELECT kind, dm_agent_code, deleted_at FROM ork_claim_chat_threads WHERE id = $1 AND claim_id = $2::uuid`,
      [threadId, claimId],
    );
    const metaRow = meta.rows[0];
    if (!metaRow || metaRow.deleted_at) {
      throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
    }
    if (metaRow.kind === "group") {
      const { isActiveGroupAgentMember } = await import("./claim-chat-groups");
      if (!(await isActiveGroupAgentMember(db, threadId, agentCode))) {
        throw new OrkError(403, "FORBIDDEN", "Агент не участник группы.");
      }
      if (replyToRaw != null && Number.isFinite(replyToRaw) && replyToRaw > 0) {
        const replyId = Math.floor(replyToRaw);
        const inThread = await db.query<{ ok: string }>(
          `SELECT 1::text AS ok FROM ork_claim_chat_messages WHERE id = $1 AND thread_id = $2 LIMIT 1`,
          [replyId, threadId],
        );
        if (!inThread.rows[0]) {
          throw new OrkError(422, "VALIDATION_ERROR", "reply_to должно относиться к той же переписке.");
        }
      }
      return { threadId, kind: "group" };
    }
    const t = await findDmThreadById(db, claimId, threadId);
    if (!t) {
      throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
    }
    if (t.dm_agent_code !== agentCode) {
      throw new OrkError(422, "VALIDATION_ERROR", "agent_code не совпадает с агентом личной переписки.");
    }
    if (replyToRaw != null && Number.isFinite(replyToRaw) && replyToRaw > 0) {
      const replyId = Math.floor(replyToRaw);
      const inThread = await db.query<{ ok: string }>(
        `SELECT 1::text AS ok FROM ork_claim_chat_messages WHERE id = $1 AND thread_id = $2 LIMIT 1`,
        [replyId, threadId],
      );
      if (!inThread.rows[0]) {
        throw new OrkError(422, "VALIDATION_ERROR", "reply_to должно относиться к той же переписке.");
      }
    }
    return { threadId, kind: "dm" };
  }

  if (replyToRaw != null && Number.isFinite(replyToRaw) && replyToRaw > 0) {
    const ref = await db.query<{ thread_id: string | null }>(
      `SELECT m.thread_id::text
         FROM ork_claim_chat_messages m
        WHERE m.id = $1 AND m.claim_id = $2::uuid`,
      [Math.floor(replyToRaw), claimId],
    );
    const row = ref.rows[0];
    if (!row?.thread_id) {
      const { ensureCommonThread } = await import("./claim-chat-common-thread");
      return { threadId: await ensureCommonThread(db, claimId), kind: "common" };
    }
    const kindRow = await db.query<{ kind: string; dm_agent_code: string | null; deleted_at: Date | null; claim_id: string }>(
      `SELECT kind, dm_agent_code, deleted_at, claim_id::text FROM ork_claim_chat_threads WHERE id = $1`,
      [row.thread_id],
    );
    const tk = kindRow.rows[0];
    if (tk?.deleted_at || tk?.claim_id !== claimId) {
      throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
    }
    if (tk?.kind === "dm") {
      if (tk.dm_agent_code !== agentCode) {
        throw new OrkError(422, "VALIDATION_ERROR", "agent_code не совпадает с агентом личной переписки.");
      }
      const replyInThread = await db.query<{ ok: string }>(
        `SELECT 1::text AS ok FROM ork_claim_chat_messages WHERE id = $1 AND thread_id = $2 LIMIT 1`,
        [Math.floor(replyToRaw), row.thread_id],
      );
      if (!replyInThread.rows[0]) {
        throw new OrkError(422, "VALIDATION_ERROR", "reply_to должно относиться к той же переписке.");
      }
      return { threadId: Number(row.thread_id), kind: "dm" };
    }
    if (tk?.kind === "group") {
      const { isActiveGroupAgentMember } = await import("./claim-chat-groups");
      if (!(await isActiveGroupAgentMember(db, Number(row.thread_id), agentCode))) {
        throw new OrkError(403, "FORBIDDEN", "Агент не участник группы.");
      }
      return { threadId: Number(row.thread_id), kind: "group" };
    }
    if (tk?.kind === "common") {
      return { threadId: Number(row.thread_id), kind: "common" };
    }
    const { ensureCommonThread } = await import("./claim-chat-common-thread");
    return { threadId: await ensureCommonThread(db, claimId), kind: "common" };
  }

  const { ensureCommonThread } = await import("./claim-chat-common-thread");
  return { threadId: await ensureCommonThread(db, claimId), kind: "common" };
}

export function chatEventThreadPayload(
  threadId: number | null,
  kind: "common" | "dm" | "group",
  title?: string | null,
): { id: number; kind: "common" | "dm" | "group"; title?: string } | null {
  if (threadId == null) return null;
  if (kind === "group" && title) return { id: threadId, kind, title };
  return { id: threadId, kind };
}

export function formatChatHistoryRow(h: {
  id: unknown;
  author_kind: string;
  author_name: string;
  text: string;
  created_at: Date | string;
}) {
  return {
    id: Number(h.id),
    author_kind: h.author_kind,
    author_name: h.author_name,
    text: h.text,
    created_at: h.created_at instanceof Date ? toMskIso(h.created_at) : String(h.created_at),
  };
}