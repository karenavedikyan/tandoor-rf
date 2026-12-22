import type { Pool, PoolClient } from "pg";
import type { OrkActor } from "./access";
import { canActOnClaimIntake } from "./claim-intake-access";
import { OrkError } from "./errors";
import { assertAgentMayWriteClaim } from "./claim-manual-lead";
import { assertClaimHumanMutationAllowed } from "./claim-lifecycle";
import { computeClaimIntake } from "./claim-intake";
import { loadClaimIntakeSource } from "./claim-intake-load";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { claimLkUrl, withTx } from "./service";
import { toMskIso } from "./format";
import { orkStageTitle } from "./stage-catalog";
import {
  agentMayWriteInThread,
  buildChatResponder,
  ensureCommonThread,
  listMessagesForThread,
  loadClaimLifecycle,
  onAgentChatWebhookDelivered,
  postThreadChatByHuman,
} from "./claim-chat-threads";
import { loadThreadOr404 } from "./claim-chat-thread-access";
import { notifyClaimLkBellOnlyToUser } from "./claim-lk-notify";
import { ORK_CLAIM_CHAT_AGENT_EVENT, ORK_CLAIM_CHAT_THREAD_EVENT, orkClaimLkBody } from "./claim-lk-event-types";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { resolveOrkAgentTitle } from "./stage-catalog";
import {
  claimChatMessageKindColumnExists,
  claimChatThreadIdColumnExists,
  claimChatThreadsTableExists,
} from "./claim-chat-schema";
import { assertClaimChatB24Link } from "./claim-chat-b24-link";
import { markAgentMessagesDelivered } from "./claim-chat-thread-ops";

type Db = Pool | PoolClient;

export { onAgentChatWebhookDelivered, buildChatResponder };

function humanRoleLabel(actor: OrkActor): string {
  if (actor.isAdmin) return "администратор";
  if (actor.orkRoles.includes("ork_head")) return "координатор";
  if (actor.orkRoles.includes("ork_executor")) return "исполнитель ОРК";
  return "ответственный";
}

export async function loadClaimChatSummary(db: Db, claimId: string) {
  if (!(await claimChatThreadsTableExists(db))) {
    const r = await db.query<{ n: string; last_kind: string | null }>(
      `SELECT COUNT(*)::text AS n,
              (SELECT author_kind FROM ork_claim_chat_messages WHERE claim_id = $1::uuid ORDER BY id DESC LIMIT 1) AS last_kind
         FROM ork_claim_chat_messages WHERE claim_id = $1::uuid`,
      [claimId],
    );
    const count = Number(r.rows[0]?.n ?? 0);
    const lastKind = r.rows[0]?.last_kind ?? null;
    return {
      count,
      last_author_kind: lastKind,
      common_thread_id: null,
      needs_your_reply: lastKind === "agent",
    };
  }
  const threadId = await ensureCommonThread(db, claimId);
  const r = await db.query<{ n: string; last_kind: string | null }>(
    `SELECT COUNT(*)::text AS n,
            (SELECT author_kind FROM ork_claim_chat_messages WHERE thread_id = $1 ORDER BY id DESC LIMIT 1) AS last_kind
       FROM ork_claim_chat_messages WHERE thread_id = $1`,
    [threadId],
  );
  const count = Number(r.rows[0]?.n ?? 0);
  const lastKind = r.rows[0]?.last_kind ?? null;
  return {
    count,
    last_author_kind: lastKind,
    common_thread_id: threadId,
    needs_your_reply: lastKind === "agent",
  };
}

export async function listClaimChatMessages(
  db: Db,
  claimId: string,
  afterId: number,
  threadId?: number,
  agentPoll?: { agent_code: string } | null,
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
  const threadsReady = await claimChatThreadsTableExists(db);
  const threadColReady = threadsReady ? await claimChatThreadIdColumnExists(db) : false;
  if (!threadsReady || !threadColReady) {
    const hasKind = await claimChatMessageKindColumnExists(db);
    const params: unknown[] = [claimId];
    let sql = `SELECT id, stage, author_kind, author_name, author_role_label, agent_code, text, created_at
                 FROM ork_claim_chat_messages WHERE claim_id = $1::uuid`;
    if (hasKind) sql += ` AND COALESCE(message_kind, 'user') <> 'system'`;
    if (await claimChatThreadIdColumnExists(db)) {
      sql += ` AND (
        thread_id IS NULL OR thread_id IN (
          SELECT id FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'common' AND deleted_at IS NULL
        )
      )`;
    }
    if (afterId > 0) {
      params.push(afterId);
      sql += ` AND id > $${params.length}`;
    }
    sql += ` ORDER BY id ASC LIMIT 500`;
    const r = await db.query(sql, params);
    return r.rows.map((row) => ({
      id: Number(row.id),
      stage: String(row.stage),
      stage_title: orkStageTitle(String(row.stage)),
      author_kind: String(row.author_kind),
      author_name: String(row.author_name),
      author_role_label: String(row.author_role_label),
      agent_code: row.agent_code ? String(row.agent_code) : null,
      text: String(row.text),
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    }));
  }
  const tid = threadId ?? (await ensureCommonThread(db, claimId));
  const rows = (await listMessagesForThread(db, tid, { afterId, limit: 500 })).filter(
    (row) => row.message_kind !== "system",
  );
  const mapped = rows.map((row) => ({
    id: Number(row.id),
    stage: String(row.stage),
    stage_title: orkStageTitle(String(row.stage)),
    author_kind: String(row.author_kind),
    author_name: String(row.author_name),
    author_role_label: String(row.author_role_label),
    agent_code: row.agent_code ? String(row.agent_code) : null,
    text: String(row.text),
    created_at: String(row.created_at),
  }));
  if (agentPoll?.agent_code && mapped.length) {
    await markAgentMessagesDelivered(
      db as Pool,
      tid,
      agentPoll.agent_code,
      mapped.map((m) => m.id),
    );
  }
  return mapped;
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
    closed_at: Date | null;
    archived_at: Date | null;
    deleted_at: Date | null;
    manual_by: string | null;
    responsible_user_id: string | null;
    category: string | null;
  }>(
    `SELECT stage, current_agent_code, closed_at, archived_at, deleted_at, manual_by::text, responsible_user_id::text, category
       FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const row = claim.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  const threadsReady = await claimChatThreadsTableExists(pool);
  const threadId = threadsReady ? await ensureCommonThread(pool, claimId) : null;
  const messages = await listClaimChatMessages(pool, claimId, afterId, threadId ?? undefined);
  const responder = await buildChatResponder(pool, row);
  let cannot_write_reason: "closed" | "archived" | "manual" | "no_right" | null = null;
  let can_write = false;
  if (row.manual_by) cannot_write_reason = "manual";
  else if (row.deleted_at) cannot_write_reason = "closed";
  else if (row.archived_at) cannot_write_reason = "archived";
  else if (row.closed_at) cannot_write_reason = "closed";
  else if (canActOnClaimIntake(actor, row)) can_write = true;
  else cannot_write_reason = "no_right";
  return { messages, can_write, cannot_write_reason, responder, thread_id: threadId };
}

export async function postClaimChatByHuman(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  textRaw: string,
): Promise<{ id: number; outboxId: number | null }> {
  if (!(await claimChatThreadsTableExists(pool))) {
    const text = textRaw.trim();
    if (text.length < 1 || text.length > 4000) {
      throw new OrkError(422, "VALIDATION_ERROR", "Сообщение: от 1 до 4000 символов.");
    }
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
        client_name: string;
        responsible_user_id: string | null;
      }>(
        `SELECT b24_task_id::text, claim_no, test_mode, stage, current_agent_code, manual_by::text, closed_at, archived_at,
                deleted_at, client_name, responsible_user_id::text
           FROM ork_claims WHERE id = $1::uuid FOR UPDATE`,
        [claimId],
      );
      const c = claim.rows[0];
      if (!c) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
      if (c.manual_by) throw new OrkError(409, "MANUAL_MODE", "Рекламация ведётся вручную, агент не подключён.");
      if (c.closed_at || c.archived_at || c.deleted_at) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
      if (!canActOnClaimIntake(actor, c)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
      const stage = c.stage ?? "P1";
      const ins = await db.query<{ id: string }>(
        `INSERT INTO ork_claim_chat_messages (
           claim_id, stage, author_kind, author_user_id, author_name, author_role_label, text
         ) VALUES ($1::uuid, $2, 'human', $3::uuid, $4, $5, $6)
         RETURNING id::text`,
        [claimId, stage, actor.userId, actor.fullName, humanRoleLabel(actor), text],
      );
      const messageId = Number(ins.rows[0]!.id);
      const history = await db.query(
        `SELECT id, author_kind, author_name, text, created_at FROM ork_claim_chat_messages
          WHERE claim_id = $1::uuid AND id < $2 ORDER BY id DESC LIMIT 10`,
        [claimId, messageId],
      );
      const responder = await buildChatResponder(db, c);
      const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
      const outboxId = await enqueueAgentEvent(db, buildDeliveryId("chat", String(messageId)), "claim.chat_message", {
        event: "claim.chat_message",
        claim_b24_task_id: Number(c.b24_task_id),
        claim_no: c.claim_no,
        claim_id: claimId,
        lk_url: claimLkUrl(claimId),
        test_mode: c.test_mode,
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
  const threadId = await ensureCommonThread(pool, claimId);
  const r = await postThreadChatByHuman(pool, claimId, threadId, actor, textRaw);
  return { id: r.id, outboxId: r.outboxIds[0] ?? null };
}

export async function postClaimChatByAgent(
  pool: Pool,
  taskId: number,
  input: { text: string; agent_code: string; reply_to?: number | null; thread_id?: number | null; b24_link?: string | null },
): Promise<{ id: number }> {
  const text = input.text.trim();
  if (text.length < 1 || text.length > 8000) {
    throw new OrkError(422, "VALIDATION_ERROR", "Сообщение: от 1 до 8000 символов.");
  }
  if (!(await claimChatThreadsTableExists(pool))) {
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
      const ins = await db.query<{ id: string }>(
        `INSERT INTO ork_claim_chat_messages (
           claim_id, stage, author_kind, author_name, author_role_label, agent_code, reply_to_id, text
         ) VALUES ($1::uuid, $2, 'agent', $3, 'агент', $4, $5, $6)
         RETURNING id::text`,
        [row.id, stage, agentName, input.agent_code, input.reply_to ?? null, text],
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
          `SELECT author_user_id::text FROM ork_claim_chat_messages
            WHERE claim_id = $1::uuid AND author_kind = 'human' ORDER BY id DESC LIMIT 1`,
          [row.id],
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
  return withTx(pool, async (db) => {
    const claim = await db.query<{
      id: string;
      claim_no: string;
      client_name: string;
      test_mode: boolean;
      stage: string | null;
      manual_by: string | null;
      b24_task_id: string;
    }>(
      `SELECT id::text, claim_no, client_name, test_mode, stage, manual_by::text, b24_task_id::text
         FROM ork_claims WHERE b24_task_id = $1`,
      [taskId],
    );
    const row = claim.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    await assertAgentMayWriteClaim(db, row.id);
    const threadId = input.thread_id ?? (await ensureCommonThread(db, row.id));
    const thread = await loadThreadOr404(db, threadId, row.id);
    if (!(await agentMayWriteInThread(db, thread, row.id, input.agent_code))) {
      throw new OrkError(403, "FORBIDDEN", "Агент не участник переписки.");
    }
    const catalog = await loadOrkAgentTitleCatalog(db);
    const agentName = resolveOrkAgentTitle(input.agent_code, catalog);
    const stage = row.stage ?? "P1";
    const b24Link = assertClaimChatB24Link(input.b24_link, { b24TaskId: Number(row.b24_task_id) });
    const ins = await db.query<{ id: string; author_user_id: string | null }>(
      `INSERT INTO ork_claim_chat_messages (
         claim_id, thread_id, stage, author_kind, author_name, author_role_label, agent_code, reply_to_id, text, b24_link
       ) VALUES ($1::uuid, $2, $3, 'agent', $4, 'агент', $5, $6, $7, $8)
       RETURNING id::text`,
      [row.id, threadId, stage, agentName, input.agent_code, input.reply_to ?? null, text, b24Link],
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
        `SELECT author_user_id::text FROM ork_claim_chat_messages
          WHERE thread_id = $1 AND author_kind = 'human' ORDER BY id DESC LIMIT 1`,
        [threadId],
      );
      notifyUserId = lastHuman.rows[0]?.author_user_id ?? null;
    }
    if (notifyUserId) {
      const commonBell = thread.kind === "common";
      await notifyClaimLkBellOnlyToUser(db, {
        recipientUserId: notifyUserId,
        claimId: row.id,
        title: `Агент ответил в чате · Рекламация №${row.claim_no} · ${row.client_name || "клиент"}`,
        body: orkClaimLkBody(row.claim_no, row.client_name),
        actorUserId: null,
        idempotencyKey: commonBell
          ? `ork:claim:chat:${row.id}:${messageId}`
          : `ork:claim:chat_thread:${threadId}:${notifyUserId}:${messageId}`,
        eventType: commonBell ? ORK_CLAIM_CHAT_AGENT_EVENT : ORK_CLAIM_CHAT_THREAD_EVENT,
      });
    }
    await db.query(
      `UPDATE ork_claim_chat_message_receipts
          SET read_at = COALESCE(read_at, NOW()), delivered_at = COALESCE(delivered_at, NOW())
        WHERE message_id = $1 AND recipient_kind = 'agent' AND recipient_agent_code = $2`,
      [messageId, input.agent_code],
    );
    return { id: messageId };
  });
}

export async function markClaimChatReadByAgent(
  pool: Pool,
  taskId: number,
  input: { thread_id: number; up_to_id: number; agent_code: string },
): Promise<void> {
  const threadsReady = await claimChatThreadsTableExists(pool);
  const colReady = threadsReady ? await claimChatThreadIdColumnExists(pool) : false;
  if (!threadsReady || !colReady) return;
  const claim = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
  const row = claim.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  const thread = await loadThreadOr404(pool, input.thread_id, row.id);
  if (!(await agentMayWriteInThread(pool, thread, row.id, input.agent_code))) {
    throw new OrkError(403, "FORBIDDEN", "Агент не участник переписки.");
  }
  await pool.query(
    `UPDATE ork_claim_chat_message_receipts
        SET read_at = COALESCE(read_at, NOW()), delivered_at = COALESCE(delivered_at, NOW())
      WHERE message_id <= $1 AND recipient_kind = 'agent' AND recipient_agent_code = $2
        AND message_id IN (SELECT id FROM ork_claim_chat_messages WHERE thread_id = $3 AND claim_id = $4::uuid)`,
    [input.up_to_id, input.agent_code, input.thread_id, row.id],
  );
}