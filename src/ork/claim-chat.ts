import type { Pool, PoolClient } from "pg";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import type { OrkActor } from "./access";
import { canActOnClaimIntake } from "./claim-intake-access";
import { computeClaimIntake } from "./claim-intake";
import { loadClaimIntakeSource } from "./claim-intake-load";
import { OrkError } from "./errors";
import { assertAgentMayWriteClaim } from "./claim-manual-lead";
import { assertClaimHumanMutationAllowed } from "./claim-lifecycle";
import { claimLkUrl, withTx } from "./service";
import { toMskIso } from "./format";
import { orkStageTitle, resolveOrkAgentTitle, defaultAgentCodeForStage } from "./stage-catalog";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { notifyClaimLkBellOnlyToUser } from "./claim-lk-notify";
import {
  ORK_CLAIM_CHAT_AGENT_DM_EVENT,
  ORK_CLAIM_CHAT_AGENT_EVENT,
  ORK_CLAIM_CHAT_AGENT_GROUP_EVENT,
  orkClaimLkBody,
  orkClaimLkBodyWithDmAgent,
  orkClaimLkBodyWithGroupThread,
} from "./claim-lk-event-types";
import { listClaimChatQuestions } from "./agent-questions-lk";
import { block1ChatScopeSql, claimChatStorageReady, ensureCommonThread } from "./claim-chat-common-thread";
import {
  assertAgentEligibleOnClaim,
  chatEventThreadPayload,
  computeClaimChatWriteFlags,
  ensureDmThread,
  findMyDmThreadRow,
  formatChatHistoryRow,
  isAgentEligibleOnClaim,
  listDmChatMessages,
  resolveAgentDmThread,
  resolveDmThreadAccess,
  isLkRoleAdmin,
} from "./claim-chat-dm";
import { canSeeClientContacts, hasOrkClaimTeamView } from "./access";
import { loadClaimChatWorkFeed } from "./claim-chat-work-feed";
import { loadCommonMemberSystemFeedItems } from "./claim-chat-common-members";
import {
  findThreadKindById,
  listGroupChatMessagesForLk,
  listGroupMembers,
  loadActiveGroupAgentMembers,
  loadGroupUserMessageHistory,
  resolveGroupNotifyHuman,
  resolveGroupThreadAccess,
} from "./claim-chat-groups";

type Db = Pool | PoolClient;

function humanRoleLabel(actor: OrkActor): string {
  if (actor.isAdmin) return "администратор";
  if (actor.orkRoles.includes("ork_head")) return "координатор";
  if (actor.orkRoles.includes("ork_executor")) return "исполнитель ОРК";
  return "ответственный";
}

export async function loadClaimChatSummary(db: Db, claimId: string) {
  const scope = await block1ChatScopeSql(db, "$1");
  const r = await db.query<{ n: string; last_kind: string | null }>(
    `SELECT COUNT(*)::text AS n,
            (SELECT author_kind FROM ork_claim_chat_messages
              WHERE claim_id = $1::uuid${scope} ORDER BY id DESC LIMIT 1) AS last_kind
       FROM ork_claim_chat_messages WHERE claim_id = $1::uuid${scope}`,
    [claimId],
  );
  const count = Number(r.rows[0]?.n ?? 0);
  return { count, last_author_kind: r.rows[0]?.last_kind ?? null };
}

export async function listClaimChatMessages(
  db: Db,
  claimId: string,
  afterId: number,
  agentScope?: { agentCode: string; threadId?: number | null },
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
  }>
> {
  if (agentScope && (await claimChatStorageReady(db))) {
    const threadId =
      agentScope.threadId != null && agentScope.threadId > 0
        ? agentScope.threadId
        : null;
  if (threadId != null) {
      const t = await db.query<{ kind: string; dm_agent_code: string | null; deleted_at: Date | null }>(
        `SELECT kind, dm_agent_code, deleted_at FROM ork_claim_chat_threads WHERE id = $1 AND claim_id = $2::uuid`,
        [threadId, claimId],
      );
      const row = t.rows[0];
      if (!row || row.deleted_at || row.kind === "common") {
        throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
      }
      if (row.kind === "group") {
        const { isActiveGroupAgentMember } = await import("./claim-chat-groups");
        if (!(await isActiveGroupAgentMember(db, threadId, agentScope.agentCode))) {
          throw new OrkError(403, "FORBIDDEN", "Агент не участник группы.");
        }
        const paramsG: unknown[] = [threadId];
        let sqlG = `SELECT id, stage, author_kind, author_name, author_role_label, agent_code, text, created_at
                      FROM ork_claim_chat_messages WHERE thread_id = $1 AND message_kind = 'user'`;
        if (afterId > 0) {
          paramsG.push(afterId);
          sqlG += ` AND id > $2`;
        }
        sqlG += ` ORDER BY id ASC LIMIT 500`;
        const rG = await db.query(sqlG, paramsG);
        return rG.rows.map((rowG) => ({
          id: Number(rowG.id),
          stage: rowG.stage,
          stage_title: orkStageTitle(rowG.stage),
          author_kind: rowG.author_kind,
          author_name: rowG.author_name,
          author_role_label: rowG.author_role_label,
          agent_code: rowG.agent_code,
          text: rowG.text,
          created_at: rowG.created_at instanceof Date ? rowG.created_at.toISOString() : String(rowG.created_at),
        }));
      }
      if (row.kind !== "dm") {
        throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
      }
      if (row.dm_agent_code !== agentScope.agentCode) {
        throw new OrkError(422, "VALIDATION_ERROR", "agent_code не совпадает с агентом личной переписки.");
      }
      const params: unknown[] = [threadId];
      let sql = `SELECT id, stage, author_kind, author_name, author_role_label, agent_code, text, created_at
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
      }));
    }
  }
  const scope = await block1ChatScopeSql(db, "$1");
  const params: unknown[] = [claimId];
  let sql = `SELECT id, stage, author_kind, author_name, author_role_label, agent_code, text, created_at
               FROM ork_claim_chat_messages WHERE claim_id = $1::uuid${scope}`;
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
  }));
}

export async function buildChatResponder(
  db: Db,
  claim: { stage: string | null; current_agent_code: string | null; category?: string | null },
) {
  const catalog = await loadOrkAgentTitleCatalog(db);
  const agentCode =
    (claim.current_agent_code && String(claim.current_agent_code).trim()) ||
    defaultAgentCodeForStage(claim.stage, claim.category ?? null) ||
    "coordinator";
  const title = resolveOrkAgentTitle(agentCode, catalog);
  return {
    agent_code: agentCode,
    title,
    stage_title: orkStageTitle(claim.stage),
  };
}

export type ClaimChatLkQuery = {
  agent?: string | null;
  thread_id?: number | null;
};

export type ParsedLkClaimChatRouting =
  | { mode: "common" }
  | { mode: "dm"; agent: string | null; thread_id: number | null };

function parseLkChatThreadIdParam(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "" || !/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return n;
}

/** LK chat routing: common only when both agent and thread_id are absent; invalid present values → 422. */
export function parseLkClaimChatRoutingParams(
  query: { agent?: unknown; thread_id?: unknown },
  bodyAgent?: unknown,
): ParsedLkClaimChatRouting {
  const threadPresent = typeof query.thread_id === "string";
  const agentQueryPresent = typeof query.agent === "string";
  const agentBodyPresent = typeof bodyAgent === "string";
  const agentPresent = agentQueryPresent || agentBodyPresent;

  let thread_id: number | null = null;
  if (threadPresent) {
    thread_id = parseLkChatThreadIdParam(String(query.thread_id));
    if (thread_id == null) {
      throw new OrkError(422, "VALIDATION_ERROR", "Некорректный thread_id.");
    }
  }

  let agent: string | null = null;
  if (agentPresent) {
    const raw = agentQueryPresent ? String(query.agent) : String(bodyAgent);
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new OrkError(422, "VALIDATION_ERROR", "Укажите код агента.");
    }
    agent = trimmed;
  }

  if (threadPresent && agentPresent) {
    throw new OrkError(422, "VALIDATION_ERROR", "Укажите либо agent, либо thread_id.");
  }

  if (!threadPresent && !agentPresent) {
    return { mode: "common" };
  }

  return {
    mode: "dm",
    agent: threadPresent ? null : agent,
    thread_id: threadPresent ? thread_id : null,
  };
}

export async function getClaimChatForLk(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  afterId: number,
  query: ClaimChatLkQuery = {},
) {
  const claim = await pool.query<{
    stage: string | null;
    current_agent_code: string | null;
    category: string | null;
    closed_at: Date | null;
    archived_at: Date | null;
    deleted_at: Date | null;
    manual_by: string | null;
    responsible_user_id: string | null;
  }>(
    `SELECT stage, current_agent_code, category, closed_at, archived_at, deleted_at, manual_by::text, responsible_user_id::text
       FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const row = claim.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");

  const agentParam = typeof query.agent === "string" ? query.agent.trim() : "";
  const threadParamRaw = query.thread_id;
  const threadParam =
    threadParamRaw != null && Number.isFinite(threadParamRaw) && threadParamRaw > 0
      ? Math.floor(threadParamRaw)
      : null;
  const wantsDm = Boolean(agentParam || threadParam != null);
  if (wantsDm) {
    if (threadParam != null) {
      const kind = await findThreadKindById(pool, claimId, threadParam);
      if (kind === "group") {
        const access = await resolveGroupThreadAccess(pool, claimId, actor, threadParam);
        if (!access) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
        const writeFlags = computeClaimChatWriteFlags(actor, row);
        const readOnly = access.mode === "admin_ro";
        const can_edit = writeFlags.can_write && access.mode === "member_rw";
        const isCreator = access.thread.created_by_user_id === actor.userId;
        const can_delete = isCreator || isLkRoleAdmin(actor);
        let can_write = can_edit;
        let cannot_write_reason = writeFlags.cannot_write_reason;
        if (readOnly) {
          can_write = false;
          if (!cannot_write_reason) cannot_write_reason = "no_right";
        }
        const messages = await listGroupChatMessagesForLk(pool, threadParam, afterId, actor);
        const members = await listGroupMembers(pool, threadParam, access.thread.created_by_user_id);
        return {
          thread: {
            id: threadParam,
            kind: "group" as const,
            title: access.thread.title,
            read_only: readOnly,
            can_edit,
            can_delete,
            members,
          },
          messages,
          can_write,
          cannot_write_reason,
        };
      }
    }
    const access = await resolveDmThreadAccess(pool, claimId, actor, {
      agentCode: agentParam || null,
      threadId: threadParam,
    });
    const thread = access.thread;
    if (!thread && agentParam) {
      await assertAgentEligibleOnClaim(pool, claimId, row, access.agentCode, actor.userId);
    }
    const catalog = await loadOrkAgentTitleCatalog(pool);
    const humanRow = await pool.query<{ full_name: string }>(
      `SELECT full_name FROM users WHERE id = $1::uuid`,
      [thread?.dm_human_user_id ?? actor.userId],
    );
    const writeFlags = computeClaimChatWriteFlags(actor, row);
    const readOnly = access.mode === "admin_ro";
    const agentEligible = await isAgentEligibleOnClaim(pool, claimId, row, access.agentCode, actor.userId);
    let can_write = writeFlags.can_write && !readOnly && agentEligible;
    let cannot_write_reason = writeFlags.cannot_write_reason;
    if (readOnly) {
      can_write = false;
      if (!cannot_write_reason) cannot_write_reason = "no_right";
    } else if (writeFlags.can_write && !agentEligible) {
      can_write = false;
      if (!cannot_write_reason) cannot_write_reason = "no_right";
    }
    const messages = thread
      ? await listDmChatMessages(pool, thread.id, afterId, actor)
      : [];
    return {
      thread: {
        id: thread?.id ?? null,
        kind: "dm" as const,
        agent_code: access.agentCode,
        agent_title: resolveOrkAgentTitle(access.agentCode, catalog) ?? access.agentCode,
        user_name: humanRow.rows[0]?.full_name ?? "",
        read_only: readOnly,
      },
      messages,
      can_write,
      cannot_write_reason,
    };
  }

  const scope = await block1ChatScopeSql(pool, "$1");
  const chatParams: unknown[] = [claimId];
  let chatSql = `SELECT id, stage, author_kind, author_user_id::text AS author_user_id, author_name, author_role_label, agent_code, text, created_at
                   FROM ork_claim_chat_messages WHERE claim_id = $1::uuid${scope}`;
  if (afterId > 0) {
    chatParams.push(afterId);
    chatSql += ` AND id > $2`;
  }
  chatSql += ` ORDER BY id ASC LIMIT 500`;
  const chatRows = await pool.query(chatSql, chatParams);
  const messages = chatRows.rows.map((row) => ({
    id: Number(row.id),
    stage: row.stage,
    stage_title: orkStageTitle(row.stage),
    author_kind: row.author_kind,
    author_name: row.author_name,
    author_role_label: row.author_role_label,
    agent_code: row.agent_code,
    text: row.text,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    mine:
      row.author_kind === "human"
      && row.author_user_id != null
      && String(row.author_user_id) === actor.userId,
  }));
  const responder = await buildChatResponder(pool, row);
  const { can_write, cannot_write_reason } = computeClaimChatWriteFlags(actor, row);
  const questions = await listClaimChatQuestions(pool, claimId, actor, row);
  const showWorkFeed = hasOrkClaimTeamView(actor);
  let feed: Awaited<ReturnType<typeof loadClaimChatWorkFeed>>["feed"] = [];
  let stages: Awaited<ReturnType<typeof loadClaimChatWorkFeed>>["stages"] = [];
  if (showWorkFeed) {
    const work = await loadClaimChatWorkFeed(
      pool,
      claimId,
      row.category,
      !canSeeClientContacts(actor),
    );
    const memberFeed = await loadCommonMemberSystemFeedItems(pool, claimId);
    feed = [...work.feed, ...memberFeed].sort((a, b) => a.created_at.localeCompare(b.created_at));
    stages = work.stages;
  }
  return {
    messages,
    questions,
    feed,
    stages,
    show_work_feed: showWorkFeed,
    can_write,
    cannot_write_reason,
    responder,
  };
}

export async function postClaimChatByHuman(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  textRaw: string,
  agentDm?: string | null,
  threadIdDm?: number | null,
): Promise<{ id: number; outboxId: number | null }> {
  const text = textRaw.trim();
  if (text.length < 1 || text.length > 4000) {
    throw new OrkError(422, "VALIDATION_ERROR", "Сообщение: от 1 до 4000 символов.");
  }
  const storageReady = await claimChatStorageReady(pool);
  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await db.query<{
      b24_task_id: string;
      claim_no: string;
      test_mode: boolean;
      stage: string | null;
      current_agent_code: string | null;
      manual_by: string | null;
      closed_at: Date | null;
      archived_at: Date | null;
      deleted_at: Date | null;
      responsible_user_id: string | null;
      client_name: string;
    }>(
      `SELECT b24_task_id::text, claim_no, test_mode, stage, current_agent_code, manual_by::text, closed_at, archived_at,
              deleted_at, responsible_user_id::text, client_name
         FROM ork_claims WHERE id = $1::uuid FOR UPDATE`,
      [claimId],
    );
    const row = claim.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (row.manual_by) throw new OrkError(409, "MANUAL_MODE", "Рекламация ведётся вручную, агент не подключён.");
    if (row.closed_at || row.archived_at || row.deleted_at) {
      throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    }
    if (!canActOnClaimIntake(actor, row)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    const stage = row.stage ?? "P1";
    const dmAgent = typeof agentDm === "string" ? agentDm.trim() : "";
    const dmThreadParam =
      threadIdDm != null && Number.isFinite(threadIdDm) && threadIdDm > 0 ? Math.floor(threadIdDm) : null;
    let threadId: number | null = null;
    let eventAgentCode: string;
    let threadKind: "common" | "dm" | "group" = "common";
    let groupTitle: string | null = null;
  let outboxIds: Array<number | null> = [];
    if (dmThreadParam != null) {
      if (!storageReady) throw new OrkError(409, "CONFLICT", "Личная переписка недоступна.");
      const threadKindResolved = await findThreadKindById(db, claimId, dmThreadParam);
      if (threadKindResolved === "group") {
        const groupAccess = await resolveGroupThreadAccess(db, claimId, actor, dmThreadParam);
        if (!groupAccess) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
        if (groupAccess.mode === "admin_ro") {
          throw new OrkError(403, "FORBIDDEN", "Администратор может только читать группу.");
        }
        threadId = dmThreadParam;
        threadKind = "group";
        groupTitle = groupAccess.thread.title;
        eventAgentCode = (await buildChatResponder(db, row)).agent_code;
      } else {
        const access = await resolveDmThreadAccess(db, claimId, actor, { threadId: dmThreadParam });
        if (access.mode === "admin_ro") {
          throw new OrkError(403, "FORBIDDEN", "Администратор может только читать чужую переписку.");
        }
        if (!access.thread) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
        if (!(await isAgentEligibleOnClaim(db, claimId, row, access.agentCode, actor.userId))) {
          throw new OrkError(403, "FORBIDDEN", "Агент недоступен для новых сообщений.");
        }
        threadId = access.thread.id;
        eventAgentCode = access.agentCode;
        threadKind = "dm";
      }
    } else if (dmAgent) {
      if (!storageReady) throw new OrkError(409, "CONFLICT", "Личная переписка недоступна.");
      const existingDm = await findMyDmThreadRow(db, claimId, actor.userId, dmAgent);
      if (existingDm) {
        if (!(await isAgentEligibleOnClaim(db, claimId, row, dmAgent, actor.userId))) {
          throw new OrkError(403, "FORBIDDEN", "Агент недоступен для новых сообщений.");
        }
        threadId = existingDm.id;
      } else {
        await assertAgentEligibleOnClaim(db, claimId, row, dmAgent, actor.userId);
        threadId = await ensureDmThread(db, claimId, actor, dmAgent);
      }
      eventAgentCode = dmAgent;
      threadKind = "dm";
    } else {
      threadId = storageReady ? await ensureCommonThread(db, claimId) : null;
      eventAgentCode = (await buildChatResponder(db, row)).agent_code;
    }
    const ins = await db.query<{ id: string }>(
      storageReady
        ? `INSERT INTO ork_claim_chat_messages (
             claim_id, thread_id, stage, author_kind, author_user_id, author_name, author_role_label, text
           ) VALUES ($1::uuid, $2, $3, 'human', $4::uuid, $5, $6, $7)
           RETURNING id::text`
        : `INSERT INTO ork_claim_chat_messages (
             claim_id, stage, author_kind, author_user_id, author_name, author_role_label, text
           ) VALUES ($1::uuid, $2, 'human', $3::uuid, $4, $5, $6)
           RETURNING id::text`,
      storageReady
        ? [claimId, threadId, stage, actor.userId, actor.fullName, humanRoleLabel(actor), text]
        : [claimId, stage, actor.userId, actor.fullName, humanRoleLabel(actor), text],
    );
    const messageId = Number(ins.rows[0]!.id);
    const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
    let outboxId: number | null = null;
    if (threadKind === "group" && threadId != null) {
      const historyRows = await loadGroupUserMessageHistory(db, threadId, messageId);
      const agentMembers = await loadActiveGroupAgentMembers(db, threadId);
      for (const memberAgent of agentMembers) {
        const oid = await enqueueAgentEvent(
          db,
          buildDeliveryId("chat", String(messageId), memberAgent),
          "claim.chat_message",
          {
            event: "claim.chat_message",
            claim_b24_task_id: Number(row.b24_task_id),
            claim_no: row.claim_no,
            claim_id: claimId,
            lk_url: claimLkUrl(claimId),
            test_mode: row.test_mode,
            stage,
            agent_code: memberAgent,
            thread: chatEventThreadPayload(threadId, "group", groupTitle),
            message: {
              id: messageId,
              text,
              created_at: toMskIso(new Date()),
              author: { name: actor.fullName, role_label: humanRoleLabel(actor), b24_id: null },
            },
            history: historyRows,
            intake: { missing: intake.missing },
          },
        );
        outboxIds.push(oid);
      }
    } else {
      const history = await db.query(
        storageReady
          ? `SELECT id, author_kind, author_name, text, created_at FROM ork_claim_chat_messages
              WHERE thread_id = $1 AND id < $2 AND COALESCE(message_kind, 'user') = 'user' ORDER BY id DESC LIMIT 10`
          : `SELECT id, author_kind, author_name, text, created_at FROM ork_claim_chat_messages
              WHERE claim_id = $1::uuid AND id < $2 ORDER BY id DESC LIMIT 10`,
        storageReady ? [threadId, messageId] : [claimId, messageId],
      );
      outboxId = await enqueueAgentEvent(db, buildDeliveryId("chat", String(messageId)), "claim.chat_message", {
        event: "claim.chat_message",
        claim_b24_task_id: Number(row.b24_task_id),
        claim_no: row.claim_no,
        claim_id: claimId,
        lk_url: claimLkUrl(claimId),
        test_mode: row.test_mode,
        stage,
        agent_code: eventAgentCode,
        thread: chatEventThreadPayload(threadId, threadKind),
        message: {
          id: messageId,
          text,
          created_at: toMskIso(new Date()),
          author: { name: actor.fullName, role_label: humanRoleLabel(actor), b24_id: null },
        },
        history: history.rows.reverse().map((h) => formatChatHistoryRow(h)),
        intake: { missing: intake.missing },
      });
    }
    return { id: messageId, outboxId, outboxIds };
  });
  if (result.outboxIds?.length) {
    for (const oid of result.outboxIds) deliverSoon(pool, oid);
  } else {
    deliverSoon(pool, result.outboxId);
  }
  return { id: result.id, outboxId: result.outboxId };
}

export async function postClaimChatByAgent(
  pool: Pool,
  taskId: number,
  input: { text: string; agent_code: string; reply_to?: number | null; thread_id?: number | null },
): Promise<{ id: number }> {
  const text = input.text.trim();
  if (text.length < 1 || text.length > 8000) {
    throw new OrkError(422, "VALIDATION_ERROR", "Сообщение: от 1 до 8000 символов.");
  }
  const storageReady = await claimChatStorageReady(pool);
  return withTx(pool, async (db) => {
    const claim = await db.query<{
      id: string;
      claim_no: string;
      client_name: string;
      test_mode: boolean;
      stage: string | null;
      manual_by: string | null;
    }>(
      `SELECT id::text, claim_no, client_name, test_mode, stage, manual_by::text FROM ork_claims WHERE b24_task_id = $1`,
      [taskId],
    );
    const row = claim.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    await assertAgentMayWriteClaim(db, row.id);
    const catalog = await loadOrkAgentTitleCatalog(db);
    const agentName = resolveOrkAgentTitle(input.agent_code, catalog);
    const stage = row.stage ?? "P1";
    const routed = storageReady
      ? await resolveAgentDmThread(db, row.id, input.agent_code, input.thread_id ?? null, input.reply_to ?? null)
      : { threadId: null as number | null, kind: "common" as const };
    const threadId = routed.threadId;
    let groupTitle: string | null = null;
    let groupCreatedBy: string | null = null;
    if (routed.kind === "group" && threadId != null) {
      const gmeta = await db.query<{ title: string; created_by_user_id: string | null }>(
        `SELECT title, created_by_user_id::text FROM ork_claim_chat_threads WHERE id = $1`,
        [threadId],
      );
      groupTitle = gmeta.rows[0]?.title ?? null;
      groupCreatedBy = gmeta.rows[0]?.created_by_user_id ?? null;
    }
    const ins = await db.query<{ id: string; author_user_id: string | null }>(
      storageReady
        ? `INSERT INTO ork_claim_chat_messages (
             claim_id, thread_id, stage, author_kind, author_name, author_role_label, agent_code, reply_to_id, text
           ) VALUES ($1::uuid, $2, $3, 'agent', $4, 'агент', $5, $6, $7)
           RETURNING id::text`
        : `INSERT INTO ork_claim_chat_messages (
             claim_id, stage, author_kind, author_name, author_role_label, agent_code, reply_to_id, text
           ) VALUES ($1::uuid, $2, 'agent', $3, 'агент', $4, $5, $6)
           RETURNING id::text`,
      storageReady
        ? [row.id, threadId, stage, agentName, input.agent_code, input.reply_to ?? null, text]
        : [row.id, stage, agentName, input.agent_code, input.reply_to ?? null, text],
    );
    const messageId = Number(ins.rows[0]!.id);
    let notifyUserId: string | null = null;
    if (routed.kind === "group" && threadId != null) {
      notifyUserId = await resolveGroupNotifyHuman(db, threadId, input.reply_to ?? null, groupCreatedBy);
      if (notifyUserId) {
        await notifyClaimLkBellOnlyToUser(db, {
          recipientUserId: notifyUserId,
          claimId: row.id,
          title: `Агент ответил в чате · Рекламация №${row.claim_no} · ${row.client_name || "клиент"}`,
          body: orkClaimLkBodyWithGroupThread(row.claim_no, row.client_name, threadId),
          actorUserId: null,
          idempotencyKey: `ork:claim:chat:${row.id}:${messageId}`,
          eventType: ORK_CLAIM_CHAT_AGENT_GROUP_EVENT,
        });
      }
    } else {
      if (input.reply_to) {
        const ref = await db.query<{ author_user_id: string | null; message_kind: string | null }>(
          `SELECT author_user_id::text, message_kind FROM ork_claim_chat_messages WHERE id = $1 AND claim_id = $2::uuid`,
          [input.reply_to, row.id],
        );
        const refRow = ref.rows[0];
        if (refRow?.author_user_id && refRow.message_kind !== "system") {
          notifyUserId = refRow.author_user_id;
        }
      }
      if (!notifyUserId) {
        const lastHuman = await db.query<{ author_user_id: string | null }>(
          storageReady
            ? `SELECT author_user_id::text FROM ork_claim_chat_messages
                WHERE thread_id = $1 AND author_kind = 'human' AND COALESCE(message_kind, 'user') = 'user'
                ORDER BY id DESC LIMIT 1`
            : `SELECT author_user_id::text FROM ork_claim_chat_messages
                WHERE claim_id = $1::uuid AND author_kind = 'human' ORDER BY id DESC LIMIT 1`,
          storageReady ? [threadId] : [row.id],
        );
        notifyUserId = lastHuman.rows[0]?.author_user_id ?? null;
      }
      if (notifyUserId) {
        const isDm = routed.kind === "dm";
        await notifyClaimLkBellOnlyToUser(db, {
          recipientUserId: notifyUserId,
          claimId: row.id,
          title: `Агент ответил в чате · Рекламация №${row.claim_no} · ${row.client_name || "клиент"}`,
          body: isDm
            ? orkClaimLkBodyWithDmAgent(row.claim_no, row.client_name, input.agent_code)
            : orkClaimLkBody(row.claim_no, row.client_name),
          actorUserId: null,
          idempotencyKey: `ork:claim:chat:${row.id}:${messageId}`,
          eventType: isDm ? ORK_CLAIM_CHAT_AGENT_DM_EVENT : ORK_CLAIM_CHAT_AGENT_EVENT,
        });
      }
    }
    return { id: messageId };
  });
}