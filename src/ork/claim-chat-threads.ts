import type { Pool, PoolClient } from "pg";
import type { OrkActor } from "./access";
import { canListOrkClaims } from "./access";
import { canViewClaim } from "./claim-access";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { computeClaimIntake } from "./claim-intake";
import { loadClaimIntakeSource } from "./claim-intake-load";
import { OrkError } from "./errors";
import { assertClaimHumanMutationAllowed } from "./claim-lifecycle";
import { claimLkUrl, withTx } from "./service";
import { feedAtIso, toMskIso } from "./format";
import { orkStageTitle, resolveOrkAgentTitle, defaultAgentCodeForStage } from "./stage-catalog";
import { notifyClaimLkBellOnlyToUser } from "./claim-lk-notify";
import { ORK_CLAIM_CHAT_THREAD_EVENT, orkClaimLkBody } from "./claim-lk-event-types";
import { buildCommonFeed, filterCommonFeedView, humanMessageStatusFromAllRecipients } from "./claim-chat-common-feed";
import { mergeCommonAgents, mergeCommonHumans, type CommonGroupHumanSource } from "./claim-chat-common-members";
import {
  assertMayViewThread,
  canWriteClaimChat,
  isThreadMemberAgent,
  loadThreadOr404,
  threadWriteBlockedReason,
  type ClaimChatThreadRow,
  type ClaimLifecycleRow,
} from "./claim-chat-thread-access";
import { loadClaimAgentQuestionForCard } from "./agent-questions-lk";
import { loadOrkClaimsList } from "./claims-list";
import { buildClaimWaitingOn } from "./claim-stage-scale";
import { claimChatThreadIdColumnExists, claimChatThreadsTableExists } from "./claim-chat-schema";
import { validateChatMemberInputs } from "./claim-chat-member-validation";

type Db = Pool | PoolClient;

const CHAT_OPEN_GRACE_SEC = 15;

function humanRoleLabel(actor: OrkActor): string {
  if (actor.isAdmin) return "администратор";
  if (actor.orkRoles.includes("ork_head")) return "координатор";
  if (actor.orkRoles.includes("ork_executor")) return "исполнитель ОРК";
  return "ответственный";
}

export async function ensureCommonThread(db: Db, claimId: string): Promise<number> {
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO ork_claim_chat_threads (claim_id, kind)
     VALUES ($1::uuid, 'common')
     ON CONFLICT (claim_id) WHERE (kind = 'common') DO NOTHING
     RETURNING id::text`,
    [claimId],
  );
  if (inserted.rows[0]) return Number(inserted.rows[0].id);
  const existing = await db.query<{ id: string }>(
    `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'common' LIMIT 1`,
    [claimId],
  );
  if (!existing.rows[0]) throw new OrkError(500, "INTERNAL", "Не удалось открыть общую переписку.");
  return Number(existing.rows[0].id);
}

export async function ensureDmThread(
  db: Db,
  claimId: string,
  humanUserId: string,
  agentCode: string,
  createdBy: string,
): Promise<number> {
  const ins = await db.query<{ id: string }>(
    `INSERT INTO ork_claim_chat_threads (claim_id, kind, dm_human_user_id, dm_agent_code, created_by_user_id)
     VALUES ($1::uuid, 'dm', $2::uuid, $3, $4::uuid)
     ON CONFLICT (claim_id, dm_human_user_id, dm_agent_code)
       WHERE (kind = 'dm' AND deleted_at IS NULL)
     DO NOTHING
     RETURNING id::text`,
    [claimId, humanUserId, agentCode, createdBy],
  );
  if (ins.rows[0]) {
    const threadId = Number(ins.rows[0].id);
    await ensureDmMembers(db, threadId, humanUserId, agentCode, createdBy);
    return threadId;
  }
  const found = await db.query<{ id: string }>(
    `SELECT id::text FROM ork_claim_chat_threads
      WHERE claim_id = $1::uuid AND kind = 'dm' AND dm_human_user_id = $2::uuid AND dm_agent_code = $3
        AND deleted_at IS NULL`,
    [claimId, humanUserId, agentCode],
  );
  if (!found.rows[0]) throw new OrkError(500, "INTERNAL", "Не удалось открыть личную переписку.");
  const threadId = Number(found.rows[0].id);
  await ensureDmMembers(db, threadId, humanUserId, agentCode, createdBy);
  return threadId;
}

async function ensureDmMembers(db: Db, threadId: number, humanUserId: string, agentCode: string, addedBy: string): Promise<void> {
  await db.query(
    `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, user_id, added_by_user_id)
     VALUES ($1, 'human', $2::uuid, $3::uuid)
     ON CONFLICT (thread_id, user_id) WHERE member_kind = 'human' AND removed_at IS NULL DO NOTHING`,
    [threadId, humanUserId, addedBy],
  );
  await db.query(
    `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, agent_code, added_by_user_id)
     VALUES ($1, 'agent', $2, $3::uuid)
     ON CONFLICT (thread_id, agent_code) WHERE member_kind = 'agent' AND removed_at IS NULL DO NOTHING`,
    [threadId, agentCode, addedBy],
  );
}

export async function listMessagesForThread(
  db: Db,
  threadId: number,
  opts: { afterId?: number; beforeId?: number; limit?: number },
): Promise<Array<Record<string, unknown>>> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const params: unknown[] = [threadId];
  let sql = `SELECT id, claim_id::text, thread_id, stage, author_kind, author_user_id::text, author_name,
                    author_role_label, agent_code, reply_to_id, text, message_kind, b24_link, created_at
               FROM ork_claim_chat_messages WHERE thread_id = $1`;
  let ascending = false;
  if (opts.beforeId && opts.beforeId > 0) {
    params.push(opts.beforeId);
    sql += ` AND id < $${params.length}`;
  } else if (opts.afterId && opts.afterId > 0) {
    params.push(opts.afterId);
    sql += ` AND id > $${params.length}`;
    ascending = true;
  }
  sql += ascending ? ` ORDER BY id ASC LIMIT ${limit}` : ` ORDER BY id DESC LIMIT ${limit}`;
  const r = await db.query(sql, params);
  const rows = ascending ? r.rows : r.rows.slice().reverse();
  return rows.map((row) => ({
    ...row,
    id: Number(row.id),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));
}

export async function loadClaimLifecycle(db: Db, claimId: string): Promise<ClaimLifecycleRow & {
  id: string;
  claim_no: string;
  client_name: string;
  b24_task_id: string;
  stage: string | null;
  current_agent_code: string | null;
  test_mode: boolean;
  agent_blocks: unknown;
  lk_client_guid: string | null;
  manager_b24_id: string | null;
}> {
  const claim = await db.query(
    `SELECT id::text, claim_no, client_name, b24_task_id::text, stage, current_agent_code, test_mode,
            manual_by::text, closed_at, archived_at, deleted_at, responsible_user_id::text, agent_blocks,
            lk_client_guid::text, manager_b24_id::text
       FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const row = claim.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  return row as never;
}

export async function markThreadRead(db: Db, threadId: number, userId: string, upToId: number): Promise<void> {
  if (upToId <= 0) return;
  await db.query(
    `INSERT INTO ork_claim_chat_thread_reads (thread_id, user_id, read_up_to_id, updated_at)
     VALUES ($1, $2::uuid, $3, NOW())
     ON CONFLICT (thread_id, user_id) DO UPDATE
       SET read_up_to_id = GREATEST(ork_claim_chat_thread_reads.read_up_to_id, EXCLUDED.read_up_to_id),
           updated_at = NOW()`,
    [threadId, userId, upToId],
  );
}

async function userRecentlyViewedThread(db: Db, threadId: number, userId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM ork_claim_chat_thread_reads
      WHERE thread_id = $1 AND user_id = $2::uuid AND updated_at > NOW() - ($3::text || ' seconds')::interval`,
    [threadId, userId, CHAT_OPEN_GRACE_SEC],
  );
  return (r.rowCount ?? 0) > 0;
}

async function insertReceiptsForMessage(
  db: Db,
  messageId: number,
  recipients: Array<{ kind: "human" | "agent"; user_id?: string; agent_code?: string }>,
  deliverHumansNow: boolean,
): Promise<void> {
  for (const rcpt of recipients) {
    if (rcpt.kind === "human" && rcpt.user_id) {
      await db.query(
        `INSERT INTO ork_claim_chat_message_receipts (message_id, recipient_kind, recipient_user_id, delivered_at)
         VALUES ($1, 'human', $2::uuid, ${deliverHumansNow ? "NOW()" : "NULL"}) ON CONFLICT DO NOTHING`,
        [messageId, rcpt.user_id],
      );
    } else if (rcpt.kind === "agent" && rcpt.agent_code) {
      await db.query(
        `INSERT INTO ork_claim_chat_message_receipts (message_id, recipient_kind, recipient_agent_code)
         VALUES ($1, 'agent', $2) ON CONFLICT DO NOTHING`,
        [messageId, rcpt.agent_code],
      );
    }
  }
}

async function markAgentReceiptDelivered(db: Db, messageId: number, agentCode: string): Promise<void> {
  await db.query(
    `UPDATE ork_claim_chat_message_receipts
        SET delivered_at = COALESCE(delivered_at, NOW())
      WHERE message_id = $1 AND recipient_kind = 'agent' AND recipient_agent_code = $2`,
    [messageId, agentCode],
  );
}

export async function onAgentChatWebhookDelivered(pool: Pool, deliveryId: string): Promise<void> {
  const m = /^chat:(\d+)(?::(.+))?$/.exec(deliveryId);
  if (!m) return;
  const messageId = Number(m[1]);
  if (!Number.isFinite(messageId)) return;
  const singleAgent = m[2] ? String(m[2]) : null;
  if (singleAgent) {
    await markAgentReceiptDelivered(pool, messageId, singleAgent);
    return;
  }
  const agents = await pool.query<{ agent_code: string }>(
    `SELECT DISTINCT recipient_agent_code AS agent_code FROM ork_claim_chat_message_receipts
      WHERE message_id = $1 AND recipient_kind = 'agent'`,
    [messageId],
  );
  for (const row of agents.rows) {
    if (row.agent_code) await markAgentReceiptDelivered(pool, messageId, row.agent_code);
  }
}

async function threadWebhookTargets(
  db: Db,
  thread: ClaimChatThreadRow,
  claim: { stage: string | null; current_agent_code: string | null; category?: string | null },
): Promise<string[]> {
  if (thread.kind === "common") {
    const responder = await buildChatResponder(db, claim);
    return [responder.agent_code];
  }
  if (thread.kind === "dm") {
    return thread.dm_agent_code ? [thread.dm_agent_code] : [];
  }
  const agents = await db.query<{ agent_code: string }>(
    `SELECT agent_code FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND member_kind = 'agent' AND removed_at IS NULL`,
    [thread.id],
  );
  return agents.rows.map((a) => a.agent_code).filter(Boolean);
}

async function buildChatResponder(
  db: Db,
  claim: { stage: string | null; current_agent_code: string | null; category?: string | null },
) {
  const catalog = await loadOrkAgentTitleCatalog(db);
  const agentCode =
    (claim.current_agent_code && String(claim.current_agent_code).trim()) ||
    defaultAgentCodeForStage(claim.stage, claim.category ?? null) ||
    "coordinator";
  return {
    agent_code: agentCode,
    title: resolveOrkAgentTitle(agentCode, catalog),
    stage_title: orkStageTitle(claim.stage),
  };
}

async function buildThreadMembersPayload(db: Db, threadId: number) {
  const r = await db.query<{ member_kind: string; user_id: string | null; agent_code: string | null; full_name: string | null }>(
    `SELECT m.member_kind, m.user_id::text, m.agent_code, u.full_name
       FROM ork_claim_chat_thread_members m
       LEFT JOIN users u ON u.id = m.user_id
      WHERE m.thread_id = $1 AND m.removed_at IS NULL`,
    [threadId],
  );
  const agents: Array<{ code: string }> = [];
  const humans: Array<{ user_id: string; name: string }> = [];
  for (const row of r.rows) {
    if (row.member_kind === "agent" && row.agent_code) agents.push({ code: row.agent_code });
    if (row.member_kind === "human" && row.user_id) humans.push({ user_id: row.user_id, name: row.full_name ?? "" });
  }
  return { agents, humans };
}

async function threadMeta(db: Db, thread: ClaimChatThreadRow) {
  const name =
    thread.kind === "common"
      ? "Общая группа"
      : thread.kind === "dm"
        ? resolveOrkAgentTitle(thread.dm_agent_code ?? "", await loadOrkAgentTitleCatalog(db))
        : thread.title || "Группа";
  return { id: Number(thread.id), kind: thread.kind, name };
}

function isPoolClient(db: Pool | PoolClient): db is PoolClient {
  return typeof (db as PoolClient).release === "function";
}

async function postThreadChatByHumanInTx(
  db: PoolClient,
  claimId: string,
  threadId: number,
  actor: OrkActor,
  text: string,
): Promise<{ id: number; outboxIds: number[] }> {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await loadClaimLifecycle(db, claimId);
    const blocked = threadWriteBlockedReason(claim);
    if (blocked === "manual") throw new OrkError(409, "MANUAL_MODE", "Рекламация ведётся вручную, агент не подключён.");
    if (blocked) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    const thread = await loadThreadOr404(db, threadId, claimId);
    const mayView = await canViewClaim(db, actor, claim);
    const mode = await assertMayViewThread(db, thread, actor, claim, mayView);
    if (mode !== "write") throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    const stage = claim.stage ?? "P1";
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claim_chat_messages (
         claim_id, thread_id, stage, author_kind, author_user_id, author_name, author_role_label, text
       ) VALUES ($1::uuid, $2, $3, 'human', $4::uuid, $5, $6, $7)
       RETURNING id::text`,
      [claimId, threadId, stage, actor.userId, actor.fullName, humanRoleLabel(actor), text],
    );
    const messageId = Number(ins.rows[0]!.id);
    const recipients = await humanMessageRecipients(db, thread, claim, actor.userId);
    await insertReceiptsForMessage(db, messageId, recipients, true);
    const history = await db.query(
      `SELECT id, author_kind, author_name, text, created_at FROM ork_claim_chat_messages
        WHERE thread_id = $1 AND id < $2 ORDER BY id DESC LIMIT 10`,
      [threadId, messageId],
    );
    const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
    const threadPayload = await threadMeta(db, thread);
    const members = await buildThreadMembersPayload(db, threadId);
    const targets = await threadWebhookTargets(db, thread, claim);
    const outboxIds: number[] = [];
    for (const agentCode of targets) {
      const outboxId = await enqueueAgentEvent(db, buildDeliveryId("chat", `${messageId}:${agentCode}`), "claim.chat_message", {
        event: "claim.chat_message",
        claim_b24_task_id: Number(claim.b24_task_id),
        claim_no: claim.claim_no,
        claim_id: claimId,
        lk_url: claimLkUrl(claimId),
        test_mode: claim.test_mode,
        stage,
        agent_code: agentCode,
        thread: threadPayload,
        members,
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
      if (outboxId) outboxIds.push(outboxId);
    }
    await notifyHumansAboutMessage(db, thread, claim, messageId, actor.userId, text);
    return { id: messageId, outboxIds };
}

export async function postThreadChatByHuman(
  pool: Pool | PoolClient,
  claimId: string,
  threadId: number,
  actor: OrkActor,
  textRaw: string,
): Promise<{ id: number; outboxIds: number[] }> {
  const text = textRaw.trim();
  if (text.length < 1 || text.length > 4000) {
    throw new OrkError(422, "VALIDATION_ERROR", "Сообщение: от 1 до 4000 символов.");
  }
  const result = isPoolClient(pool)
    ? await postThreadChatByHumanInTx(pool, claimId, threadId, actor, text)
    : await withTx(pool, (db) => postThreadChatByHumanInTx(db, claimId, threadId, actor, text));
  if (!isPoolClient(pool)) {
    for (const oid of result.outboxIds) deliverSoon(pool, oid);
  }
  return { id: result.id, outboxIds: result.outboxIds };
}

async function humanMessageRecipients(
  db: Db,
  thread: ClaimChatThreadRow,
  claim: Awaited<ReturnType<typeof loadClaimLifecycle>>,
  authorUserId: string,
): Promise<Array<{ kind: "human" | "agent"; user_id?: string; agent_code?: string }>> {
  const out: Array<{ kind: "human" | "agent"; user_id?: string; agent_code?: string }> = [];
  if (thread.kind === "dm") {
    if (thread.dm_agent_code) out.push({ kind: "agent", agent_code: thread.dm_agent_code });
    return out;
  }
  if (thread.kind === "group") {
    const members = await db.query<{ member_kind: string; user_id: string | null; agent_code: string | null }>(
      `SELECT member_kind, user_id::text, agent_code FROM ork_claim_chat_thread_members
        WHERE thread_id = $1 AND removed_at IS NULL`,
      [thread.id],
    );
    for (const m of members.rows) {
      if (m.member_kind === "agent" && m.agent_code) out.push({ kind: "agent", agent_code: m.agent_code });
      if (m.member_kind === "human" && m.user_id && m.user_id !== authorUserId) {
        out.push({ kind: "human", user_id: m.user_id });
      }
    }
    return out;
  }
  const agents = await computeCommonAgentsForClaim(db, claim.id, claim);
  for (const a of agents) out.push({ kind: "agent", agent_code: a.agent_code });
  if (claim.responsible_user_id && claim.responsible_user_id !== authorUserId) {
    out.push({ kind: "human", user_id: claim.responsible_user_id });
  }
  const manualHumans = await db.query<{ user_id: string }>(
    `SELECT user_id::text FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND manual_common AND member_kind = 'human' AND removed_at IS NULL`,
    [thread.id],
  );
  for (const h of manualHumans.rows) {
    if (h.user_id !== authorUserId) out.push({ kind: "human", user_id: h.user_id });
  }
  return out;
}

async function notifyHumansAboutMessage(
  db: Db,
  thread: ClaimChatThreadRow,
  claim: Awaited<ReturnType<typeof loadClaimLifecycle>>,
  messageId: number,
  authorUserId: string,
  text: string,
): Promise<void> {
  const bodyPreview = text.length > 120 ? `${text.slice(0, 117)}…` : text;
  const title = `Сообщение в чате · Рекламация №${claim.claim_no} · ${claim.client_name || "клиент"}`;
  const recipients = await humanMessageRecipients(db, thread, claim, authorUserId);
  const humans = recipients.filter((r) => r.kind === "human" && r.user_id);
  for (const h of humans) {
    if (!h.user_id) continue;
    if (await userRecentlyViewedThread(db, Number(thread.id), h.user_id)) continue;
    await notifyClaimLkBellOnlyToUser(db, {
      recipientUserId: h.user_id,
      claimId: claim.id,
      title,
      body: `${orkClaimLkBody(claim.claim_no, claim.client_name)} · ${bodyPreview}`,
      actorUserId: authorUserId,
      idempotencyKey: `ork:claim:chat_thread:${thread.id}:${h.user_id}:${messageId}`,
      eventType: ORK_CLAIM_CHAT_THREAD_EVENT,
    });
  }
}

/** Block-1 list: after_id only; optional thread_id must belong to claim (common default when threaded). */
export async function resolveAgentChatListThread(
  db: Db,
  claimId: string,
  threadId: number | null,
  agentCode?: string | null,
): Promise<number | null> {
  const threadsReady = await claimChatThreadsTableExists(db);
  const colReady = threadsReady ? await claimChatThreadIdColumnExists(db) : false;
  if (!threadsReady || !colReady) return null;
  if (threadId && threadId > 0) {
    const thread = await loadThreadOr404(db, threadId, claimId);
    if (thread.deleted_at) throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
    const code = agentCode?.trim() ?? "";
    if (code && !(await agentMayWriteInThread(db, thread, claimId, code))) {
      throw new OrkError(404, "NOT_FOUND", "Переписка не найдена.");
    }
    return threadId;
  }
  return ensureCommonThread(db, claimId);
}

export async function agentMayWriteInThread(
  db: Db,
  thread: ClaimChatThreadRow,
  claimId: string,
  agentCode: string,
): Promise<boolean> {
  const code = agentCode.trim();
  if (!code) return false;
  if (thread.kind === "dm") return thread.dm_agent_code === code;
  if (thread.kind === "group") return isThreadMemberAgent(db, Number(thread.id), code);
  if (thread.kind === "common") {
    const claim = await loadClaimLifecycle(db, claimId);
    const agents = await computeCommonAgentsForClaim(db, claimId, claim);
    return agents.some((a) => a.agent_code === code);
  }
  return false;
}

export async function computeCommonAgentsForClaim(
  db: Db,
  claimId: string,
  claim: {
    current_agent_code: string | null;
    agent_blocks: unknown;
    stage?: string | null;
    category?: string | null;
  },
) {
  const blocks: string[] = [];
  if (Array.isArray(claim.agent_blocks)) {
    for (const b of claim.agent_blocks) {
      if (b && typeof b === "object" && typeof (b as { agent?: string }).agent === "string") {
        blocks.push((b as { agent: string }).agent);
      }
    }
  }
  const chatted = await db.query<{ agent_code: string }>(
    `SELECT DISTINCT m.agent_code FROM ork_claim_chat_messages m
      JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common' AND t.deleted_at IS NULL
     WHERE m.claim_id = $1::uuid AND m.author_kind = 'agent' AND m.agent_code IS NOT NULL`,
    [claimId],
  );
  const effectiveCurrent =
    (claim.current_agent_code && String(claim.current_agent_code).trim()) ||
    defaultAgentCodeForStage(claim.stage ?? null, claim.category ?? null) ||
    "coordinator";
  const threadId = await ensureCommonThread(db, claimId);
  const manual = await db.query<{ agent_code: string }>(
    `SELECT agent_code FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND manual_common AND member_kind = 'agent' AND removed_at IS NULL`,
    [threadId],
  );
  return mergeCommonAgents({
    current_agent_code: effectiveCurrent,
    block_agents: blocks,
    chat_agents: chatted.rows.map((r) => r.agent_code),
    manual_agents: manual.rows.map((r) => r.agent_code),
  });
}

export async function computeCommonHumansForClaim(
  db: Db,
  claimId: string,
  claim: {
    responsible_user_id: string | null;
    manual_by: string | null;
  },
): Promise<CommonGroupHumanSource[]> {
  const rows: CommonGroupHumanSource[] = [];
  if (claim.responsible_user_id) {
    const u = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [
      claim.responsible_user_id,
    ]);
    rows.push({
      user_id: claim.responsible_user_id,
      full_name: u.rows[0]?.full_name ?? "",
      role_hint: "ответственный",
    });
  }
  if (claim.manual_by) {
    const u = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [claim.manual_by]);
    rows.push({ user_id: claim.manual_by, full_name: u.rows[0]?.full_name ?? "", role_hint: "ведёт вручную" });
  }
  const approvers = await db.query<{ user_id: string; full_name: string }>(
    `SELECT DISTINCT aa.user_id::text, u.full_name FROM ork_approval_approvers aa
      JOIN ork_approvals a ON a.id = aa.approval_id
      JOIN users u ON u.id = aa.user_id
     WHERE a.claim_id = $1::uuid`,
    [claimId],
  );
  for (const a of approvers.rows) {
    rows.push({ user_id: a.user_id, full_name: a.full_name, role_hint: "согласующий" });
  }
  const questions = await db.query<{ user_id: string; full_name: string }>(
    `SELECT DISTINCT q.addressee_user_id::text AS user_id, u.full_name FROM ork_agent_questions q
      JOIN users u ON u.id = q.addressee_user_id WHERE q.claim_id = $1::uuid`,
    [claimId],
  );
  for (const q of questions.rows) {
    rows.push({ user_id: q.user_id, full_name: q.full_name, role_hint: "вопрос агента" });
  }
  const expert = await db.query<{ user_id: string; full_name: string }>(
    `SELECT r.expert_user_id::text AS user_id, u.full_name
       FROM ork_claim_expert_requests r
       JOIN users u ON u.id = r.expert_user_id
      WHERE r.claim_id = $1::uuid AND r.closed_at IS NULL
      ORDER BY r.created_at DESC LIMIT 1`,
    [claimId],
  );
  for (const e of expert.rows) {
    rows.push({ user_id: e.user_id, full_name: e.full_name, role_hint: "эксперт" });
  }
  const chatted = await db.query<{ user_id: string; full_name: string }>(
    `SELECT DISTINCT m.author_user_id::text AS user_id, u.full_name
       FROM ork_claim_chat_messages m
       JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
       JOIN users u ON u.id = m.author_user_id
      WHERE m.claim_id = $1::uuid AND m.author_kind = 'human' AND m.author_user_id IS NOT NULL`,
    [claimId],
  );
  for (const c of chatted.rows) {
    rows.push({ user_id: c.user_id, full_name: c.full_name, role_hint: "в рекламации" });
  }
  const threadId = await ensureCommonThread(db, claimId);
  const manual = await db.query<{ user_id: string; full_name: string }>(
    `SELECT m.user_id::text, u.full_name FROM ork_claim_chat_thread_members m
      JOIN users u ON u.id = m.user_id
     WHERE m.thread_id = $1 AND m.manual_common AND m.member_kind = 'human' AND m.removed_at IS NULL`,
    [threadId],
  );
  for (const m of manual.rows) {
    rows.push({ user_id: m.user_id, full_name: m.full_name, role_hint: "добавлен", manual: true });
  }
  return mergeCommonHumans(rows);
}

export async function getClaimChatsScreen(pool: Pool, claimId: string, actor: OrkActor) {
  const claim = await loadClaimLifecycle(pool, claimId);
  if (!(await canViewClaim(pool, actor, claim))) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  const commonThreadId = await ensureCommonThread(pool, claimId);
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const agents = await computeCommonAgentsForClaim(pool, claimId, claim);
  const agentRows = [];
  for (const a of agents) {
    const dmId = await ensureDmThread(pool, claimId, actor.userId, a.agent_code, actor.userId);
    const preview = await threadPreview(pool, dmId, actor.userId);
    const stageTitle = orkStageTitle(claim.stage);
    const previewLine =
      preview.last_message_text?.trim() ||
      (a.leads_stage ? `Ведёт этап «${stageTitle}»` : "Работал по рекламации");
    agentRows.push({
      agent_code: a.agent_code,
      thread_id: dmId,
      name: resolveOrkAgentTitle(a.agent_code, catalog),
      leads_stage: Boolean(a.leads_stage),
      preview_line: previewLine,
      ...preview,
      last_message_text: preview.last_message_text ?? previewLine,
    });
  }
  const groups = await listGroupThreads(pool, claimId, actor);
  const commonPreview = await threadPreview(pool, commonThreadId, actor.userId);
  const lastKind = await pool.query<{ author_kind: string }>(
    `SELECT author_kind FROM ork_claim_chat_messages WHERE thread_id = $1 ORDER BY id DESC LIMIT 1`,
    [commonThreadId],
  );
  const openQ = await pool.query<{ addressee_user_id: string }>(
    `SELECT addressee_user_id::text FROM ork_agent_questions WHERE claim_id = $1::uuid AND status = 'open' LIMIT 1`,
    [claimId],
  );
  const commonNeedsReply = openQ.rows[0]
    ? openQ.rows[0].addressee_user_id === actor.userId
    : lastKind.rows[0]?.author_kind === "agent";
  const adminDms =
    actor.isAdmin
      ? await listAdminDmThreads(pool, claimId, catalog)
      : [];
  const blocked = threadWriteBlockedReason(claim);
  return {
    claim: {
      id: claim.id,
      claim_no: claim.claim_no,
      client_name: claim.client_name,
      stage: claim.stage,
      stage_title: orkStageTitle(claim.stage),
    },
    common_thread_id: commonThreadId,
    agents: agentRows,
    groups: [
      {
        id: commonThreadId,
        kind: "common",
        title: "Общая группа",
        needs_reply: commonNeedsReply,
        ...commonPreview,
      },
      ...groups,
    ],
    admin_direct_messages: adminDms,
    can_write: !blocked && canWriteClaimChat(actor, claim),
    cannot_write_reason: blocked,
    manual_mode: Boolean(claim.manual_by),
    archived: Boolean(claim.archived_at),
    closed: Boolean(claim.closed_at || claim.deleted_at),
    self_id: actor.userId,
  };
}

async function threadPreview(db: Db, threadId: number, userId: string) {
  const last = await db.query<{ text: string; created_at: Date; author_name: string }>(
    `SELECT text, created_at, author_name FROM ork_claim_chat_messages
      WHERE thread_id = $1 AND message_kind = 'user' ORDER BY id DESC LIMIT 1`,
    [threadId],
  );
  const unread = await unreadCount(db, threadId, userId);
  const row = last.rows[0];
  return {
    last_message_text: row?.text ?? null,
    last_message_at: row?.created_at instanceof Date ? row.created_at.toISOString() : null,
    last_message_author: row?.author_name ?? null,
    unread,
  };
}

async function unreadCount(db: Db, threadId: number, userId: string): Promise<number> {
  const read = await db.query<{ read_up_to_id: string }>(
    `SELECT read_up_to_id::text FROM ork_claim_chat_thread_reads WHERE thread_id = $1 AND user_id = $2::uuid`,
    [threadId, userId],
  );
  const upTo = Number(read.rows[0]?.read_up_to_id ?? 0);
  const r = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_claim_chat_messages
      WHERE thread_id = $1 AND message_kind = 'user' AND id > $2
        AND NOT (author_kind = 'human' AND author_user_id = $3::uuid)`,
    [threadId, upTo, userId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

async function listGroupThreads(db: Db, claimId: string, actor: OrkActor) {
  const r = await db.query<ClaimChatThreadRow>(
    `SELECT id::text, claim_id::text, kind, title, dm_human_user_id::text, dm_agent_code, created_by_user_id::text, deleted_at
       FROM ork_claim_chat_threads
      WHERE claim_id = $1::uuid AND kind = 'group' AND deleted_at IS NULL
      ORDER BY created_at ASC`,
    [claimId],
  );
  const out = [];
  for (const t of r.rows) {
    try {
      const claim = await loadClaimLifecycle(db, claimId);
      const mayView = await canViewClaim(db, actor, claim);
      await assertMayViewThread(db, t, actor, claim, mayView);
    } catch {
      continue;
    }
    const preview = await threadPreview(db, Number(t.id), actor.userId);
    const mem = await db.query<{ member_kind: string; user_id: string | null; agent_code: string | null }>(
      `SELECT member_kind, user_id::text, agent_code FROM ork_claim_chat_thread_members
        WHERE thread_id = $1 AND removed_at IS NULL`,
      [t.id],
    );
    out.push({
      id: Number(t.id),
      kind: "group",
      title: t.title || "Группа",
      member_agent_codes: mem.rows.filter((r) => r.member_kind === "agent").map((r) => r.agent_code!),
      member_user_ids: mem.rows.filter((r) => r.member_kind === "human").map((r) => r.user_id!),
      ...preview,
    });
  }
  return out;
}

async function listAdminDmThreads(db: Db, claimId: string, catalog: Awaited<ReturnType<typeof loadOrkAgentTitleCatalog>>) {
  const r = await db.query(
    `SELECT t.id::text AS thread_id, t.dm_agent_code, t.dm_human_user_id::text, u.full_name AS human_name
       FROM ork_claim_chat_threads t
       JOIN users u ON u.id = t.dm_human_user_id
      WHERE t.claim_id = $1::uuid AND t.kind = 'dm' AND t.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM ork_claim_chat_messages m WHERE m.thread_id = t.id AND m.message_kind = 'user')`,
    [claimId],
  );
  return r.rows.map((row) => ({
    thread_id: Number(row.thread_id),
    agent_code: row.dm_agent_code,
    agent_name: resolveOrkAgentTitle(row.dm_agent_code, catalog),
    human_user_id: row.dm_human_user_id,
    human_name: row.human_name,
  }));
}

export async function getThreadFeedForLk(
  pool: Pool,
  claimId: string,
  threadId: number,
  actor: OrkActor,
  opts: { afterId?: number; beforeId?: number; view?: "all" | "important" },
) {
  const claim = await loadClaimLifecycle(pool, claimId);
  const mayView = await canViewClaim(pool, actor, claim);
  const thread = await loadThreadOr404(pool, threadId, claimId);
  const access = await assertMayViewThread(pool, thread, actor, claim, mayView);
  const messages = await listMessagesForThread(pool, threadId, opts);
  const oldestId = messages.length ? Number(messages[0]!.id) : null;
  const hasMore = !opts.afterId && messages.length >= 50;
  const lastId = messages.length ? Number(messages[messages.length - 1]!.id) : 0;
  if (lastId > 0 && access !== "read") await markThreadRead(pool, threadId, actor.userId, lastId);
  const receipts = await loadAllReceiptsForMessages(
    pool,
    messages.map((m) => Number(m.id)),
  );
  const enriched = messages.map((m) => {
    const row = m as Record<string, unknown>;
    const isMine = row.author_user_id === actor.userId && row.author_kind === "human";
    return {
      ...row,
      status: isMine ? humanMessageStatusFromAllRecipients(receipts.get(Number(row.id)) ?? []) : null,
    };
  });
  if (thread.kind !== "common") {
    return {
      items: enriched.map((m) => {
        const row = m as Record<string, unknown>;
        return {
          kind: "message" as const,
          message: m,
          important: true,
          at: feedAtIso(row.created_at),
        };
      }),
      counts: { all: enriched.length, important: enriched.length },
      can_write: access === "write",
      cannot_write_reason: threadWriteBlockedReason(claim),
      has_more: hasMore,
      oldest_id: oldestId,
    };
  }
  const pagingOlder = Boolean(opts.beforeId && opts.beforeId > 0);
  const incremental = Boolean(opts.afterId && opts.afterId > 0);
  let metaSince: Date | null = null;
  if (incremental && opts.afterId) {
    const anchor = await pool.query<{ created_at: Date }>(
      `SELECT created_at FROM ork_claim_chat_messages WHERE id = $1 AND thread_id = $2`,
      [opts.afterId, threadId],
    );
    metaSince = anchor.rows[0]?.created_at ?? null;
  }
  const events =
    pagingOlder
      ? { rows: [] as Array<Record<string, unknown>> }
      : incremental && metaSince
        ? await pool.query(
            `SELECT id::text, kind, created_at, payload, agent_code, actor_label AS title, text
               FROM ork_claim_events
              WHERE claim_id = $1::uuid AND created_at > $2
              ORDER BY created_at ASC LIMIT 200`,
            [claimId, metaSince],
          )
        : incremental
          ? { rows: [] as Array<Record<string, unknown>> }
          : await pool.query(
              `SELECT id::text, kind, created_at, payload, agent_code, actor_label AS title, text
                 FROM ork_claim_events WHERE claim_id = $1::uuid ORDER BY created_at ASC LIMIT 500`,
              [claimId],
            );
  const openQuestionRaw = await loadClaimAgentQuestionForCard(pool, claimId, claim.stage, actor);
  if (openQuestionRaw && "created_at" in openQuestionRaw) {
    (openQuestionRaw as { created_at: string }).created_at = feedAtIso(openQuestionRaw.created_at);
  }
  const openQuestion = openQuestionRaw;
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const feed = buildCommonFeed({
    messages: enriched,
    events: events.rows.map((e) => ({
      id: String(e.id),
      kind: String(e.kind),
      created_at: e.created_at instanceof Date ? e.created_at.toISOString() : String(e.created_at),
      payload: e.payload,
      agent_code: e.agent_code ? String(e.agent_code) : null,
      title: e.title ? String(e.title) : undefined,
      text: typeof e.text === "string" ? e.text : undefined,
    })),
    agentBlocks: (Array.isArray(claim.agent_blocks) ? claim.agent_blocks : []) as never[],
    stageTitle: orkStageTitle,
    agentTitle: (code: string | null | undefined) => resolveOrkAgentTitle(code ?? "", catalog) ?? "",
    openQuestion: pagingOlder ? null : openQuestion,
    includeMeta: !pagingOlder && (!incremental || events.rows.length > 0 || openQuestion?.status === "open"),
  });
  const view = opts.view ?? "important";
  const items = filterCommonFeedView(feed.items, view);
  const qSnap =
    openQuestion && openQuestion.status === "open"
      ? {
          addressee_name: String((openQuestion.addressee as { name?: string })?.name ?? ""),
          escalate_at:
            typeof openQuestion.escalate_at === "string" ? openQuestion.escalate_at : null,
        }
      : null;
  let waitingOn = buildClaimWaitingOn({
    closedAt: claim.closed_at,
    agentTitle: resolveOrkAgentTitle(claim.current_agent_code, catalog),
    slaDueAt: null,
    agentQuestion: qSnap,
    approvals: [],
  });
  if (waitingOn.kind === "agent_question" && openQuestion) {
    const addrId = String((openQuestion.addressee as { user_id?: string })?.user_id ?? "");
    const label =
      addrId === actor.userId
        ? "за вами"
        : waitingOn.label
          ? `за ${waitingOn.label}`
          : "за адресатом";
    waitingOn = { ...waitingOn, label };
  } else if (waitingOn.kind === "agent" && qSnap) {
    waitingOn = { kind: "agent_question", label: "за вами", due_at: waitingOn.due_at };
  }
  const memberCount = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_claim_chat_thread_members WHERE thread_id = $1 AND removed_at IS NULL`,
    [threadId],
  );
  return {
    items,
    counts: feed.counts,
    can_write: access === "write",
    cannot_write_reason: threadWriteBlockedReason(claim),
    has_more: hasMore,
    oldest_id: oldestId,
    waiting_on: waitingOn,
    participants_count: Number(memberCount.rows[0]?.n ?? 0),
    thread_kind: thread.kind,
    b24_task_id: claim.b24_task_id,
  };
}

export async function loadAllReceiptsForMessages(db: Db, messageIds: number[]) {
  const map = new Map<number, Array<{ delivered_at: string | null; read_at: string | null }>>();
  if (!messageIds.length) return map;
  const r = await db.query(
    `SELECT message_id, delivered_at, read_at FROM ork_claim_chat_message_receipts WHERE message_id = ANY($1::bigint[])`,
    [messageIds],
  );
  for (const row of r.rows) {
    const id = Number(row.message_id);
    const list = map.get(id) ?? [];
    list.push({
      delivered_at: row.delivered_at instanceof Date ? row.delivered_at.toISOString() : row.delivered_at,
      read_at: row.read_at instanceof Date ? row.read_at.toISOString() : row.read_at,
    });
    map.set(id, list);
  }
  return map;
}

export async function loadClaimChatsPicker(pool: Pool, actor: OrkActor, q: string) {
  if (!canListOrkClaims(actor)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
  const list = await loadOrkClaimsList(pool, actor);
  let items = (list.items as Array<Record<string, unknown>>).filter((row) => !row.archived && !row.deleted);
  const query = q.trim().toLowerCase();
  if (query) {
    items = items.filter((row) => {
      const no = String(row.num ?? row.claim_no ?? "").toLowerCase();
      const client = String(row.client ?? row.client_name ?? "").toLowerCase();
      return no.includes(query) || client.includes(query);
    });
  }
  const waiting = items.filter((r) => r.waiting_me);
  const rest = items.filter((r) => !r.waiting_me);
  rest.sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));
  return { waiting_you: waiting, other: rest, waiting_you_count: waiting.length };
}

function defaultGroupTitle(names: string[]): string {
  if (!names.length) return "Группа";
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} и ${names[1]}`;
  return `${names[0]} и ещё ${names.length - 1}`;
}

export async function createClaimChatGroup(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  input: { title?: string; agent_codes: string[]; user_ids: string[] },
): Promise<{ thread_id: number }> {
  const agents = [...new Set(input.agent_codes.map((c) => c.trim()).filter(Boolean))];
  const users = [...new Set(input.user_ids.filter(Boolean))];
  if (!users.includes(actor.userId)) users.push(actor.userId);
  const otherHumans = users.filter((u) => u !== actor.userId);
  if (!agents.length && !otherHumans.length) {
    throw new OrkError(422, "VALIDATION_ERROR", "Отметьте хотя бы одного агента или сотрудника.");
  }
  return withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await loadClaimLifecycle(db, claimId);
    const blocked = threadWriteBlockedReason(claim);
    if (blocked === "manual") throw new OrkError(409, "CLAIM_MANUAL", "Рекламация ведётся вручную.");
    if (blocked) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    if (!canWriteClaimChat(actor, claim)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    await validateChatMemberInputs(db, claimId, agents, users.filter((u) => u !== actor.userId));
    let title = (input.title ?? "").trim().slice(0, 40);
    if (!title) {
      const catalog = await loadOrkAgentTitleCatalog(db);
      const names: string[] = [];
      for (const c of agents.slice(0, 2)) names.push(resolveOrkAgentTitle(c, catalog) ?? c);
      if (names.length < 2 && users.length) {
        const u = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [users[0]!]);
        names.push(u.rows[0]?.full_name ?? "Сотрудник");
      }
      title = defaultGroupTitle(names);
    }
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claim_chat_threads (claim_id, kind, title, created_by_user_id)
       VALUES ($1::uuid, 'group', $2, $3::uuid) RETURNING id::text`,
      [claimId, title, actor.userId],
    );
    const threadId = Number(ins.rows[0]!.id);
    await addGroupMembersTx(db, threadId, claimId, actor, agents, users, true);
    await insertSystemMessage(db, claimId, threadId, claim.stage ?? "P1", `Создана группа «${title}».`);
    const thread = await loadThreadOr404(db, threadId, claimId);
    const { enqueueChatJoinedForAgent } = await import("./claim-chat-thread-ops");
    const { deliverSoon } = await import("./agent-webhook");
    for (const code of agents) {
      const oid = await enqueueChatJoinedForAgent(db, claim, thread, code, actor.fullName);
      if (oid) deliverSoon(pool, oid);
    }
    return { thread_id: threadId };
  });
}

async function insertSystemMessage(db: Db, claimId: string, threadId: number, stage: string, text: string): Promise<void> {
  await db.query(
    `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
     VALUES ($1::uuid, $2, $3, 'human', 'Система', $4, 'system')`,
    [claimId, threadId, stage, text],
  );
}

async function addGroupMembersTx(
  db: Db,
  threadId: number,
  claimId: string,
  actor: OrkActor,
  agentCodes: string[],
  userIds: string[],
  initial: boolean,
): Promise<void> {
  void claimId;
  for (const code of agentCodes) {
    await db.query(
      `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, agent_code, added_by_user_id)
       SELECT $1, 'agent', $2, $3::uuid
        WHERE NOT EXISTS (
          SELECT 1 FROM ork_claim_chat_thread_members
           WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL
        )`,
      [threadId, code, actor.userId],
    );
  }
  for (const uid of userIds) {
    await db.query(
      `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, user_id, added_by_user_id)
       SELECT $1, 'human', $2::uuid, $3::uuid
        WHERE NOT EXISTS (
          SELECT 1 FROM ork_claim_chat_thread_members
           WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL
        )`,
      [threadId, uid, actor.userId],
    );
  }
  if (!initial) {
    const catalog = await loadOrkAgentTitleCatalog(db);
    const addedNames = [
      ...agentCodes.map((c) => resolveOrkAgentTitle(c, catalog)),
      ...(await Promise.all(
        userIds.map(async (id) => {
          const u = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [id]);
          return u.rows[0]?.full_name ?? id;
        }),
      )),
    ];
    if (addedNames.length) {
      const claim = await loadClaimLifecycle(db, claimId);
      await insertSystemMessage(db, claimId, threadId, claim.stage ?? "P1", `Добавлены: ${addedNames.join(", ")}.`);
    }
  }
}

export async function deleteClaimChatGroup(pool: Pool, claimId: string, threadId: number, actor: OrkActor): Promise<void> {
  await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await loadClaimLifecycle(db, claimId);
    const blocked = threadWriteBlockedReason(claim);
    if (blocked === "manual") throw new OrkError(409, "CLAIM_MANUAL", "Рекламация ведётся вручную.");
    if (blocked) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    const thread = await loadThreadOr404(db, threadId, claimId);
    if (thread.kind !== "group") throw new OrkError(409, "INVALID", "Нельзя удалить эту переписку.");
    const mayView = await canViewClaim(db, actor, claim);
    await assertMayViewThread(db, thread, actor, claim, mayView);
    if (!canWriteClaimChat(actor, claim)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    if (!actor.isAdmin && thread.created_by_user_id !== actor.userId) {
      throw new OrkError(403, "FORBIDDEN", "Удалить группу может только создатель или администратор.");
    }
    await db.query(`UPDATE ork_claim_chat_threads SET deleted_at = NOW() WHERE id = $1`, [threadId]);
  });
}

export async function promoteDmToGroup(
  pool: Pool,
  claimId: string,
  threadId: number,
  actor: OrkActor,
  input: { agent_codes: string[]; user_ids: string[] },
): Promise<{ thread_id: number }> {
  const extraAgents = input.agent_codes.map((c) => c.trim()).filter(Boolean);
  const extraUsers = input.user_ids.filter(Boolean);
  if (!extraAgents.length && !extraUsers.length) {
    throw new OrkError(422, "VALIDATION_ERROR", "Отметьте, кого добавить.");
  }
  return withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await loadClaimLifecycle(db, claimId);
    const blocked = threadWriteBlockedReason(claim);
    if (blocked === "manual") throw new OrkError(409, "CLAIM_MANUAL", "Рекламация ведётся вручную.");
    if (blocked) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    if (!canWriteClaimChat(actor, claim)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    const thread = await loadThreadOr404(db, threadId, claimId);
    if (thread.kind !== "dm") throw new OrkError(409, "INVALID", "Переписка уже группа.");
    if (thread.dm_human_user_id !== actor.userId) {
      throw new OrkError(403, "FORBIDDEN", "Превратить в группу может только автор переписки.");
    }
    await db.query(`SELECT pg_advisory_xact_lock($1::bigint)`, [BigInt(threadId)]);
    const recheck = await loadThreadOr404(db, threadId, claimId);
    if (recheck.kind !== "dm") throw new OrkError(409, "INVALID", "Переписка уже группа.");
    await validateChatMemberInputs(db, claimId, extraAgents, extraUsers);
    const catalog = await loadOrkAgentTitleCatalog(db);
    const title = defaultGroupTitle([
      resolveOrkAgentTitle(thread.dm_agent_code ?? "", catalog) ?? thread.dm_agent_code ?? "агент",
    ]);
    await db.query(
      `UPDATE ork_claim_chat_threads SET kind = 'group', title = $2, dm_human_user_id = NULL, dm_agent_code = NULL,
              created_by_user_id = COALESCE(created_by_user_id, $3::uuid)
        WHERE id = $1`,
      [threadId, title.slice(0, 40), actor.userId],
    );
    await addGroupMembersTx(db, threadId, claimId, actor, extraAgents, extraUsers, false);
    const claimRow = await loadClaimLifecycle(db, claimId);
    await insertSystemMessage(
      db,
      claimId,
      threadId,
      claimRow.stage ?? "P1",
      "Переписка стала группой, история видна всем. Добавлены: " +
        [...extraAgents, ...extraUsers].join(", "),
    );
    return { thread_id: threadId };
  });
}

export { buildChatResponder };