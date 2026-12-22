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
import { ORK_CLAIM_CHAT_AGENT_EVENT, orkClaimLkBody } from "./claim-lk-event-types";
import { listClaimChatQuestions } from "./agent-questions-lk";
import { block1ChatScopeSql, claimChatStorageReady, ensureCommonThread } from "./claim-chat-common-thread";
import { canSeeClientContacts, hasOrkClaimTeamView } from "./access";
import { loadClaimChatWorkFeed } from "./claim-chat-work-feed";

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

export async function getClaimChatForLk(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  afterId: number,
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
  let cannot_write_reason: "closed" | "archived" | "manual" | "no_right" | null = null;
  let can_write = false;
  if (row.manual_by) cannot_write_reason = "manual";
  else if (row.deleted_at) cannot_write_reason = "closed";
  else if (row.archived_at) cannot_write_reason = "archived";
  else if (row.closed_at) cannot_write_reason = "closed";
  else if (canActOnClaimIntake(actor, row)) can_write = true;
  else cannot_write_reason = "no_right";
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
    feed = work.feed;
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
    const threadId = storageReady ? await ensureCommonThread(db, claimId) : null;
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
    const history = await db.query(
      storageReady
        ? `SELECT id, author_kind, author_name, text, created_at FROM ork_claim_chat_messages
            WHERE thread_id = $1 AND id < $2 ORDER BY id DESC LIMIT 10`
        : `SELECT id, author_kind, author_name, text, created_at FROM ork_claim_chat_messages
            WHERE claim_id = $1::uuid AND id < $2 ORDER BY id DESC LIMIT 10`,
      storageReady ? [threadId, messageId] : [claimId, messageId],
    );
    const responder = await buildChatResponder(db, row);
    const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId("chat", String(messageId)), "claim.chat_message", {
      event: "claim.chat_message",
      claim_b24_task_id: Number(row.b24_task_id),
      claim_no: row.claim_no,
      claim_id: claimId,
      lk_url: claimLkUrl(claimId),
      test_mode: row.test_mode,
      stage,
      agent_code: responder.agent_code,
      message: {
        id: messageId,
        text,
        created_at: toMskIso(new Date()),
        author: { name: actor.fullName, role_label: humanRoleLabel(actor), b24_id: null },
      },
      history: history.rows.reverse().map((h) => ({
        id: Number(h.id),
        author_kind: h.author_kind,
        author_name: h.author_name,
        text: h.text,
        created_at: h.created_at instanceof Date ? toMskIso(h.created_at) : String(h.created_at),
      })),
      intake: { missing: intake.missing },
    });
    return { id: messageId, outboxId };
  });
  deliverSoon(pool, result.outboxId);
  return result;
}

export async function postClaimChatByAgent(
  pool: Pool,
  taskId: number,
  input: { text: string; agent_code: string; reply_to?: number | null },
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
    const threadId = storageReady ? await ensureCommonThread(db, row.id) : null;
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
    if (input.reply_to) {
      const ref = await db.query<{ author_user_id: string | null }>(
        `SELECT author_user_id::text FROM ork_claim_chat_messages WHERE id = $1 AND claim_id = $2::uuid`,
        [input.reply_to, row.id],
      );
      notifyUserId = ref.rows[0]?.author_user_id ?? null;
    }
    if (!notifyUserId) {
      const lastHuman = await db.query<{ author_user_id: string | null }>(
        storageReady
          ? `SELECT author_user_id::text FROM ork_claim_chat_messages
              WHERE thread_id = $1 AND author_kind = 'human' ORDER BY id DESC LIMIT 1`
          : `SELECT author_user_id::text FROM ork_claim_chat_messages
              WHERE claim_id = $1::uuid AND author_kind = 'human' ORDER BY id DESC LIMIT 1`,
        storageReady ? [threadId] : [row.id],
      );
      notifyUserId = lastHuman.rows[0]?.author_user_id ?? null;
    }
    if (notifyUserId) {
      await notifyClaimLkBellOnlyToUser(db, {
        recipientUserId: notifyUserId,
        claimId: row.id,
        title: `Агент ответил в чате · Рекламация №${row.claim_no} · ${row.client_name || "клиент"}`,
        body: orkClaimLkBody(row.claim_no, row.client_name),
        actorUserId: null,
        idempotencyKey: `ork:claim:chat:${row.id}:${messageId}`,
        eventType: ORK_CLAIM_CHAT_AGENT_EVENT,
      });
    }
    return { id: messageId };
  });
}