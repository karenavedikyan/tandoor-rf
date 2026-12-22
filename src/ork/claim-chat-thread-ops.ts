import type { Pool, PoolClient } from "pg";

type TxDb = Pool | PoolClient;
import type { OrkActor } from "./access";
import { canListOrkClaims } from "./access";
import { canViewClaim } from "./claim-access";
import { listOrkTeamAssignees } from "./claim-human-actions";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { OrkError } from "./errors";
import { assertClaimHumanMutationAllowed } from "./claim-lifecycle";
import { claimLkUrl, withTx } from "./service";
import { toMskIso } from "./format";
import { resolveOrkAgentTitle } from "./stage-catalog";
import { buildClaimWaitingOn } from "./claim-stage-scale";
import { loadOrkClaimsList } from "./claims-list";
import {
  assertMayViewThread,
  canWriteClaimChat,
  loadThreadOr404,
  threadWriteBlockedReason,
  type ClaimChatThreadRow,
} from "./claim-chat-thread-access";
import {
  computeCommonAgentsForClaim,
  computeCommonHumansForClaim,
  ensureCommonThread,
  loadClaimLifecycle,
} from "./claim-chat-threads";
import { loadBitrix24Config } from "../bitrix24/config";

async function threadHistory(db: TxDb, threadId: number, beforeId: number) {
  const history = await db.query(
    `SELECT id, author_kind, author_name, text, created_at FROM ork_claim_chat_messages
      WHERE thread_id = $1 AND id < $2 ORDER BY id DESC LIMIT 10`,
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

async function threadMeta(db: TxDb, thread: ClaimChatThreadRow) {
  const catalog = await loadOrkAgentTitleCatalog(db);
  const name =
    thread.kind === "common"
      ? "Общая группа"
      : thread.kind === "dm"
        ? resolveOrkAgentTitle(thread.dm_agent_code ?? "", catalog)
        : thread.title || "Группа";
  return { id: Number(thread.id), kind: thread.kind, name };
}

export async function enqueueChatJoinedForAgent(
  db: TxDb,
  claim: Awaited<ReturnType<typeof loadClaimLifecycle>>,
  thread: ClaimChatThreadRow,
  agentCode: string,
  addedByName: string,
): Promise<number | null> {
  const lastMsg = await db.query<{ id: string }>(
    `SELECT id::text FROM ork_claim_chat_messages WHERE thread_id = $1 ORDER BY id DESC LIMIT 1`,
    [thread.id],
  );
  const upId = Number(lastMsg.rows[0]?.id ?? 0);
  const history = upId > 0 ? await threadHistory(db, Number(thread.id), upId + 1) : [];
  const members = await db.query(
    `SELECT member_kind, user_id::text, agent_code FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND removed_at IS NULL`,
    [thread.id],
  );
  const threadPayload = await threadMeta(db, thread);
  const outboxId = await enqueueAgentEvent(db, buildDeliveryId("chat_joined", `${thread.id}:${agentCode}`), "claim.chat_joined", {
    event: "claim.chat_joined",
    claim_b24_task_id: Number(claim.b24_task_id),
    claim_no: claim.claim_no,
    claim_id: claim.id,
    lk_url: claimLkUrl(claim.id),
    test_mode: claim.test_mode,
    agent_code: agentCode,
    thread: threadPayload,
    added_by: addedByName,
    members: {
      agents: members.rows.filter((m) => m.member_kind === "agent").map((m) => ({ code: m.agent_code })),
      humans: members.rows
        .filter((m) => m.member_kind === "human")
        .map((m) => ({ user_id: m.user_id })),
    },
    history,
  });
  return outboxId;
}

export async function loadClaimChatParticipants(pool: Pool, claimId: string, actor: OrkActor) {
  const claim = await loadClaimLifecycle(pool, claimId);
  if (!(await canViewClaim(pool, actor, claim))) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const agents = await pool.query<{ code: string; title: string; active: boolean }>(
    `SELECT code, title, active FROM ork_agents WHERE section = 'ork' AND active ORDER BY sort_order, code`,
  );
  const computedAgents = await computeCommonAgentsForClaim(pool, claimId, claim);
  const computedMap = new Map(computedAgents.map((a) => [a.agent_code, a]));
  const team = await listOrkTeamAssignees(pool);
  const commonHumans = await computeCommonHumansForClaim(pool, claimId, claim);
  const commonThreadId = await ensureCommonThread(pool, claimId);
  const manualAgents = await pool.query<{ agent_code: string }>(
    `SELECT agent_code FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND manual_common AND member_kind = 'agent' AND removed_at IS NULL`,
    [commonThreadId],
  );
  const manualHumans = await pool.query<{ user_id: string }>(
    `SELECT user_id::text FROM ork_claim_chat_thread_members
      WHERE thread_id = $1 AND manual_common AND member_kind = 'human' AND removed_at IS NULL`,
    [commonThreadId],
  );
  const manualAgentSet = new Set(manualAgents.rows.map((r) => r.agent_code));
  const manualHumanSet = new Set(manualHumans.rows.map((r) => r.user_id));
  return {
    agents: agents.rows.map((a) => {
      const c = computedMap.get(a.code);
      return {
        code: a.code,
        name: resolveOrkAgentTitle(a.code, catalog),
        leads_stage: Boolean(c?.leads_stage),
        in_claim: Boolean(c),
        manual: manualAgentSet.has(a.code),
        removable: manualAgentSet.has(a.code),
      };
    }),
    staff: team.map((t) => {
      const h = commonHumans.find((x) => x.user_id === t.user_id);
      return {
        user_id: t.user_id,
        full_name: t.full_name,
        ork_role: t.ork_role,
        role_hint: h?.role_hint ?? "в рекламации",
        manual: manualHumanSet.has(t.user_id),
        removable: manualHumanSet.has(t.user_id),
      };
    }),
    common_thread_id: commonThreadId,
  };
}

export async function addCommonThreadMembers(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  input: { agent_codes: string[]; user_ids: string[] },
): Promise<void> {
  await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await loadClaimLifecycle(db, claimId);
    const blocked = threadWriteBlockedReason(claim);
    if (blocked === "manual") throw new OrkError(409, "CLAIM_MANUAL", "Рекламация ведётся вручную.");
    if (blocked) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    if (!canWriteClaimChat(actor, claim)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    const agent_codes = [...new Set(input.agent_codes.map((c) => c.trim()).filter(Boolean))];
    const user_ids = [...new Set(input.user_ids.filter(Boolean))];
    const { validateChatMemberInputs } = await import("./claim-chat-member-validation");
    await validateChatMemberInputs(db, claimId, agent_codes, user_ids);
    const threadId = await ensureCommonThread(db, claimId);
    const thread = await loadThreadOr404(db, threadId, claimId);
    const catalog = await loadOrkAgentTitleCatalog(db);
    const added: string[] = [];
    for (const code of agent_codes) {
      const ins = await db.query(
        `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, agent_code, manual_common, added_by_user_id)
         SELECT $1, 'agent', $2, TRUE, $3::uuid
          WHERE NOT EXISTS (
            SELECT 1 FROM ork_claim_chat_thread_members
             WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL
          )
         RETURNING id`,
        [threadId, code, actor.userId],
      );
      if ((ins.rowCount ?? 0) > 0) {
        added.push(resolveOrkAgentTitle(code, catalog) ?? code);
        const oid = await enqueueChatJoinedForAgent(db, claim, thread, code, actor.fullName);
        if (oid) deliverSoon(pool, oid);
      }
    }
    for (const uid of user_ids) {
      const ins = await db.query(
        `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, user_id, manual_common, added_by_user_id)
         SELECT $1, 'human', $2::uuid, TRUE, $3::uuid
          WHERE NOT EXISTS (
            SELECT 1 FROM ork_claim_chat_thread_members
             WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL
          )
         RETURNING id`,
        [threadId, uid, actor.userId],
      );
      if ((ins.rowCount ?? 0) > 0) {
        const u = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [uid]);
        added.push(u.rows[0]?.full_name ?? uid);
      }
    }
    if (added.length) {
      await db.query(
        `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
         VALUES ($1::uuid, $2, $3, 'human', 'Система', $4, 'system')`,
        [claimId, threadId, claim.stage ?? "P1", `Добавлены: ${added.join(", ")}.`],
      );
    }
  });
}

export async function removeCommonThreadMember(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  input: { kind: "human" | "agent"; user_id?: string; agent_code?: string },
): Promise<void> {
  await withTx(pool, async (db) => {
    const claim = await loadClaimLifecycle(db, claimId);
    if (!canWriteClaimChat(actor, claim)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    const threadId = await ensureCommonThread(db, claimId);
    const catalog = await loadOrkAgentTitleCatalog(db);
    let label = "";
    if (input.kind === "agent" && input.agent_code) {
      const r = await db.query(
        `UPDATE ork_claim_chat_thread_members SET removed_at = NOW()
          WHERE thread_id = $1 AND manual_common AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL
          RETURNING agent_code`,
        [threadId, input.agent_code],
      );
      if (!(r.rowCount ?? 0)) throw new OrkError(409, "INVALID", "Участника нельзя убрать.");
      label = resolveOrkAgentTitle(input.agent_code, catalog) ?? input.agent_code;
    } else if (input.kind === "human" && input.user_id) {
      const r = await db.query(
        `UPDATE ork_claim_chat_thread_members SET removed_at = NOW()
          WHERE thread_id = $1 AND manual_common AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL
          RETURNING user_id`,
        [threadId, input.user_id],
      );
      if (!(r.rowCount ?? 0)) throw new OrkError(409, "INVALID", "Участника нельзя убрать.");
      const u = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [input.user_id]);
      label = u.rows[0]?.full_name ?? input.user_id;
    } else throw new OrkError(422, "VALIDATION_ERROR", "Укажите участника.");
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
       VALUES ($1::uuid, $2, $3, 'human', 'Система', $4, 'system')`,
      [claimId, threadId, claim.stage ?? "P1", `Убраны: ${label}.`],
    );
  });
}

export async function patchClaimChatGroup(
  pool: Pool,
  claimId: string,
  threadId: number,
  actor: OrkActor,
  input: { title?: string; agent_codes: string[]; user_ids: string[] },
): Promise<void> {
  const agents = [...new Set(input.agent_codes.map((c) => c.trim()).filter(Boolean))];
  const users = [...new Set(input.user_ids.filter(Boolean))];
  if (!agents.length && !users.length) {
    throw new OrkError(422, "VALIDATION_ERROR", "Отметьте хотя бы одного агента или сотрудника.");
  }
  await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await loadClaimLifecycle(db, claimId);
    const blocked = threadWriteBlockedReason(claim);
    if (blocked === "manual") throw new OrkError(409, "CLAIM_MANUAL", "Рекламация ведётся вручную.");
    if (blocked) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    const thread = await loadThreadOr404(db, threadId, claimId);
    if (thread.kind !== "group") throw new OrkError(409, "INVALID", "Не группа.");
    const mayView = await canViewClaim(db, actor, claim);
    const access = await assertMayViewThread(db, thread, actor, claim, mayView);
    if (access !== "write") throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
    if (thread.created_by_user_id && !users.includes(thread.created_by_user_id)) users.push(thread.created_by_user_id);
    const { validateChatMemberInputs } = await import("./claim-chat-member-validation");
    await validateChatMemberInputs(db, claimId, agents, users);
    if (input.title !== undefined) {
      const title = input.title.trim().slice(0, 40);
      if (title) await db.query(`UPDATE ork_claim_chat_threads SET title = $2 WHERE id = $1`, [threadId, title]);
    }
    const prev = await db.query<{ member_kind: string; user_id: string | null; agent_code: string | null }>(
      `SELECT member_kind, user_id::text, agent_code FROM ork_claim_chat_thread_members
        WHERE thread_id = $1 AND removed_at IS NULL`,
      [threadId],
    );
    const prevAgents = new Set(prev.rows.filter((r) => r.member_kind === "agent").map((r) => r.agent_code!));
    const prevHumans = new Set(prev.rows.filter((r) => r.member_kind === "human").map((r) => r.user_id!));
    const nextAgents = new Set(agents);
    const nextHumans = new Set(users);
    const addedA = agents.filter((c) => !prevAgents.has(c));
    const removedA = [...prevAgents].filter((c) => !nextAgents.has(c));
    const addedU = users.filter((u) => !prevHumans.has(u));
    const removedU = [...prevHumans].filter((u) => !nextHumans.has(u));
    if (thread.created_by_user_id && removedU.includes(thread.created_by_user_id)) {
      throw new OrkError(422, "VALIDATION_ERROR", "Создателя группы нельзя убрать из состава.");
    }
    for (const c of removedA) {
      await db.query(
        `UPDATE ork_claim_chat_thread_members SET removed_at = NOW()
          WHERE thread_id = $1 AND member_kind = 'agent' AND agent_code = $2 AND removed_at IS NULL`,
        [threadId, c],
      );
    }
    for (const u of removedU) {
      await db.query(
        `UPDATE ork_claim_chat_thread_members SET removed_at = NOW()
          WHERE thread_id = $1 AND member_kind = 'human' AND user_id = $2::uuid AND removed_at IS NULL`,
        [threadId, u],
      );
    }
    const catalog = await loadOrkAgentTitleCatalog(db);
    for (const c of addedA) {
      await db.query(
        `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, agent_code, added_by_user_id)
         SELECT $1, 'agent', $2, $3::uuid WHERE NOT EXISTS (
          SELECT 1 FROM ork_claim_chat_thread_members WHERE thread_id = $1 AND agent_code = $2 AND removed_at IS NULL)`,
        [threadId, c, actor.userId],
      );
      const oid = await enqueueChatJoinedForAgent(db, claim, thread, c, actor.fullName);
      if (oid) deliverSoon(pool, oid);
    }
    for (const u of addedU) {
      await db.query(
        `INSERT INTO ork_claim_chat_thread_members (thread_id, member_kind, user_id, added_by_user_id)
         SELECT $1, 'human', $2::uuid, $3::uuid WHERE NOT EXISTS (
          SELECT 1 FROM ork_claim_chat_thread_members WHERE thread_id = $1 AND user_id = $2::uuid AND removed_at IS NULL)`,
        [threadId, u, actor.userId],
      );
    }
    const fmt = async (codes: string[], ids: string[]) => {
      const names = codes.map((c) => resolveOrkAgentTitle(c, catalog) ?? c);
      for (const id of ids) {
        const r = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [id]);
        names.push(r.rows[0]?.full_name ?? id);
      }
      return names;
    };
    if (addedA.length || addedU.length) {
      const names = await fmt(addedA, addedU);
      await db.query(
        `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
         VALUES ($1::uuid, $2, $3, 'human', 'Система', $4, 'system')`,
        [claimId, threadId, claim.stage ?? "P1", `Добавлены: ${names.join(", ")}.`],
      );
    }
    if (removedA.length || removedU.length) {
      const names = await fmt(removedA, removedU);
      await db.query(
        `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
         VALUES ($1::uuid, $2, $3, 'human', 'Система', $4, 'system')`,
        [claimId, threadId, claim.stage ?? "P1", `Убраны: ${names.join(", ")}.`],
      );
    }
  });
}

export async function loadClaimChatsPickerSorted(pool: Pool, actor: OrkActor, q: string) {
  if (!canListOrkClaims(actor)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
  const list = await loadOrkClaimsList(pool, actor);
  const lastByClaim = await pool.query<{ claim_id: string; last_at: Date }>(
    `SELECT claim_id::text, MAX(created_at) AS last_at FROM ork_claim_chat_messages
      WHERE message_kind = 'user' GROUP BY claim_id`,
  );
  const lastMap = new Map(lastByClaim.rows.map((r) => [r.claim_id, r.last_at.toISOString()]));
  let items = (list.items as Array<Record<string, unknown>>).filter(
    (row) => !row.archived && !row.deleted && !row.closed,
  );
  const query = q.trim().toLowerCase();
  if (query) {
    items = items.filter((row) => {
      const no = String(row.num ?? row.claim_no ?? "").toLowerCase();
      const client = String(row.client ?? row.client_name ?? "").toLowerCase();
      return no.includes(query) || client.includes(query);
    });
  }
  const enrich = (row: Record<string, unknown>) => ({
    ...row,
    claim_id: row.id ?? row.claim_id,
    last_chat_at: lastMap.get(String(row.id ?? row.claim_id)) ?? null,
  });
  const waiting = items.filter((r) => r.waiting_me).map(enrich);
  const rest = items.filter((r) => !r.waiting_me).map(enrich);
  rest.sort((a, b) =>
    String(b.last_chat_at ?? (b as Record<string, unknown>).updated_at ?? "").localeCompare(
      String(a.last_chat_at ?? (a as Record<string, unknown>).updated_at ?? ""),
    ),
  );
  return { waiting_you: waiting, other: rest, waiting_you_count: waiting.length };
}

export function b24TaskUrl(taskId: string | number | null): string | null {
  if (!taskId) return null;
  void loadBitrix24Config();
  const base = process.env.BITRIX24_PORTAL_PUBLIC_URL?.trim() || "";
  if (!base) return null;
  const root = base.startsWith("http") ? base.replace(/\/$/, "") : `https://${base.replace(/\/$/, "")}`;
  return `${root}/company/personal/user/0/tasks/task/view/${taskId}/`;
}

export async function loadClaimChatsScreenExtras(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  base: Record<string, unknown>,
) {
  const claim = await loadClaimLifecycle(pool, claimId);
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const waitingOn = buildClaimWaitingOn({
    closedAt: claim.closed_at,
    agentTitle: resolveOrkAgentTitle(claim.current_agent_code, catalog),
    slaDueAt: null,
    approvals: [],
  });
  const common = (base.groups as Array<Record<string, unknown>>)?.find((g) => g.kind === "common");
  const needsReply =
    common?.last_message_author &&
    String(common.last_message_author) !== actor.fullName &&
    (await pool.query(
      `SELECT author_kind FROM ork_claim_chat_messages WHERE thread_id = $1 ORDER BY id DESC LIMIT 1`,
      [common?.id],
    )).rows[0]?.author_kind === "agent";
  return {
    waiting_on: waitingOn,
    b24_task_url: b24TaskUrl(claim.b24_task_id),
    b24_task_id: claim.b24_task_id,
    common_needs_reply: Boolean(needsReply),
  };
}

export async function markAgentMessagesDelivered(
  db: Pool,
  threadId: number,
  agentCode: string,
  messageIds: number[],
): Promise<void> {
  if (!messageIds.length) return;
  await db.query(
    `UPDATE ork_claim_chat_message_receipts
        SET delivered_at = COALESCE(delivered_at, NOW())
      WHERE message_id = ANY($1::bigint[]) AND recipient_kind = 'agent' AND recipient_agent_code = $2`,
    [messageIds, agentCode],
  );
}
