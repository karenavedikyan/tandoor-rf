import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { generateAgentApiKey, hashAgentApiKey } from "./keys";
import { formatAgentConnectionStatus, isAgentOnline } from "./presence";
import {
  encryptAgentChatSignalToken,
  isAgentChatSignalSecretConfigured,
  missingAgentChatSignalSecretMessage,
} from "./signal-crypto";
import { type AgentSignalState, signalStateFromRow } from "./signal-store";
import { parseAgentSignalWebhookUrl } from "./signal-url";
import { deliverAgentChatSoon } from "./webhook";
import {
  AgentChatValidationError,
  parseAgentName,
  parseAgentProfileText,
  parseConnectPermissions,
  parseOptionalSignalToken,
  parseOptionalSignalUrl,
  parseSignalWebhookToken,
  validateConnectSignalPair,
} from "./validate";
import { buildAgentInstruction } from "./agent-instruction";
import type { AgentConnectInput, AgentConnectProfile } from "./connect-profile";
import { RESERVED_AGENT_CODES } from "./connect-profile";
import { deactivateOrkTeamRow, syncOrkTeamRow } from "./ork-team-sync";
import { loadOrkConfig } from "../ork/config";

type Db = Pool | PoolClient;

const ACTIVE_ROOM_SQL = `deleted_at IS NULL AND archived_at IS NULL`;

export type AgentRow = {
  id: string;
  code: string;
  name: string;
  role_note: string;
  when_to_call: string;
  builtin: boolean;
  ork_linked: boolean;
  ork_team: boolean;
  perm_read_claims: boolean;
  perm_write_stage_chat: boolean;
  perm_give_conclusion: boolean;
  last_seen_at: Date | null;
};

const AGENT_ROW_SQL = `id::text, code, name, role_note, when_to_call, builtin, ork_linked, ork_team,
       perm_read_claims, perm_write_stage_chat, perm_give_conclusion, last_seen_at`;

export async function getAgentByCode(db: Db, code: string): Promise<AgentRow | null> {
  const r = await db.query<AgentRow>(
    `SELECT ${AGENT_ROW_SQL} FROM agent_chat_agents WHERE code = $1 AND deleted_at IS NULL`,
    [code],
  );
  return r.rows[0] ?? null;
}

export async function getAgentById(db: Db, id: string): Promise<AgentRow | null> {
  const r = await db.query<AgentRow>(
    `SELECT ${AGENT_ROW_SQL} FROM agent_chat_agents WHERE id = $1::uuid AND deleted_at IS NULL`,
    [id],
  );
  return r.rows[0] ?? null;
}

export async function getAgentByApiKeyHash(db: Db, keyHash: string): Promise<AgentRow | null> {
  const r = await db.query<AgentRow>(
    `SELECT ${AGENT_ROW_SQL} FROM agent_chat_agents WHERE api_key_hash = $1 AND deleted_at IS NULL`,
    [keyHash],
  );
  return r.rows[0] ?? null;
}

export async function getRoomByCode(
  db: Db,
  code: string,
): Promise<{ id: string; code: string; name: string; note: string; archived_at: Date | null; deleted_at: Date | null } | null> {
  const r = await db.query<{
    id: string;
    code: string;
    name: string;
    note: string;
    archived_at: Date | null;
    deleted_at: Date | null;
  }>(
    `SELECT id::text, code, name, note, archived_at, deleted_at FROM agent_chat_rooms WHERE code = $1`,
    [code],
  );
  return r.rows[0] ?? null;
}

async function getAdminLastRead(db: Db, userId: string, roomId: string | null, dmAgentId: string | null): Promise<number> {
  if (roomId) {
    const r = await db.query<{ last_read_message_id: string }>(
      `SELECT last_read_message_id::text FROM agent_chat_admin_reads
        WHERE user_id = $1::uuid AND room_id = $2::uuid AND dm_agent_id IS NULL`,
      [userId, roomId],
    );
    return Number(r.rows[0]?.last_read_message_id ?? 0);
  }
  const r = await db.query<{ last_read_message_id: string }>(
    `SELECT last_read_message_id::text FROM agent_chat_admin_reads
      WHERE user_id = $1::uuid AND dm_agent_id = $2::uuid AND room_id IS NULL`,
    [userId, dmAgentId],
  );
  return Number(r.rows[0]?.last_read_message_id ?? 0);
}

function isPgUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "23505";
}

export async function buildAdminState(db: Db, userId: string): Promise<{
  groups: Array<{
    id: string;
    code: string;
    name: string;
    unread: number;
    members: Array<{ code: string; name: string }>;
    last_message_text: string | null;
    last_message_at: string | null;
  }>;
  agents: Array<{
    id: string;
    code: string;
    name: string;
    role_note: string;
    when_to_call: string;
    builtin: boolean;
    ork_linked: boolean;
    ork_team: boolean;
    perm_read_claims: boolean;
    perm_write_stage_chat: boolean;
    perm_give_conclusion: boolean;
    connection: string;
    online: boolean;
    unread: number;
    last_message_text: string | null;
    last_message_at: string | null;
    signal: AgentSignalState | null;
  }>;
}> {
  const roomsR = await db.query<{ id: string; code: string; name: string }>(
    `SELECT id::text, code, name FROM agent_chat_rooms WHERE ${ACTIVE_ROOM_SQL} ORDER BY name`,
  );
  const agentsR = await db.query<
    AgentRow & {
      signal_webhook_url: string | null;
      signal_webhook_token_enc: string | null;
      signal_last_delivery_at: Date | null;
      signal_last_delivery_error: string | null;
    }
  >(
    `SELECT ${AGENT_ROW_SQL},
            signal_webhook_url, signal_webhook_token_enc, signal_last_delivery_at, signal_last_delivery_error
       FROM agent_chat_agents WHERE deleted_at IS NULL ORDER BY name`,
  );
  const membersR = await db.query<{ room_id: string; code: string; name: string }>(
    `SELECT rm.room_id::text, a.code, a.name
       FROM agent_chat_room_members rm
       JOIN agent_chat_agents a ON a.id = rm.agent_id
      WHERE a.deleted_at IS NULL`,
  );
  const membersByRoom = new Map<string, Array<{ code: string; name: string }>>();
  for (const m of membersR.rows) {
    const list = membersByRoom.get(m.room_id) ?? [];
    list.push({ code: m.code, name: m.name });
    membersByRoom.set(m.room_id, list);
  }

  const groups = [];
  for (const room of roomsR.rows) {
    const lastRead = await getAdminLastRead(db, userId, room.id, null);
    const unreadR = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM agent_chat_messages m
        WHERE m.room_id = $1::uuid AND m.id > $2 AND m.author_agent_id IS NOT NULL`,
      [room.id, lastRead],
    );
    const lastR = await db.query<{ text: string; created_at: Date }>(
      `SELECT text, created_at FROM agent_chat_messages
        WHERE room_id = $1::uuid ORDER BY id DESC LIMIT 1`,
      [room.id],
    );
    groups.push({
      id: room.id,
      code: room.code,
      name: room.name,
      unread: Number(unreadR.rows[0]?.c ?? 0),
      members: membersByRoom.get(room.id) ?? [],
      last_message_text: lastR.rows[0]?.text ?? null,
      last_message_at: lastR.rows[0]?.created_at.toISOString() ?? null,
    });
  }

  const agents = [];
  for (const a of agentsR.rows) {
    const lastRead = await getAdminLastRead(db, userId, null, a.id);
    const unreadR = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM agent_chat_messages m
        WHERE m.dm_agent_id = $1::uuid AND m.id > $2 AND m.author_agent_id IS NOT NULL`,
      [a.id, lastRead],
    );
    const lastR = await db.query<{ text: string; created_at: Date }>(
      `SELECT text, created_at FROM agent_chat_messages
        WHERE dm_agent_id = $1::uuid OR (
          room_id IN (SELECT room_id FROM agent_chat_room_members WHERE agent_id = $1::uuid)
          AND author_user_id IS NOT NULL
        )
        ORDER BY id DESC LIMIT 1`,
      [a.id],
    );
    agents.push({
      id: a.id,
      code: a.code,
      name: a.name,
      role_note: a.role_note,
      when_to_call: a.when_to_call,
      builtin: a.builtin,
      ork_linked: a.ork_linked,
      ork_team: a.ork_team,
      perm_read_claims: a.perm_read_claims,
      perm_write_stage_chat: a.perm_write_stage_chat,
      perm_give_conclusion: a.perm_give_conclusion,
      connection: formatAgentConnectionStatus(a.last_seen_at),
      online: isAgentOnline(a.last_seen_at),
      unread: Number(unreadR.rows[0]?.c ?? 0),
      last_message_text: lastR.rows[0]?.text ?? null,
      last_message_at: lastR.rows[0]?.created_at.toISOString() ?? null,
      signal: a.builtin
        ? null
        : signalStateFromRow({
            signal_webhook_url: a.signal_webhook_url,
            signal_webhook_token_enc: a.signal_webhook_token_enc,
            signal_last_delivery_at: a.signal_last_delivery_at,
            signal_last_delivery_error: a.signal_last_delivery_error,
          }),
    });
  }

  return { groups, agents };
}

type MessageRow = {
  id: string;
  text: string;
  needs_reply: boolean;
  created_at: Date;
  author_user_id: string | null;
  author_agent_id: string | null;
  admin_name: string | null;
  agent_code: string | null;
  agent_name: string | null;
  agent_deleted: boolean | null;
  delivery_status: string | null;
  room_code: string | null;
  room_name: string | null;
  dm_agent_id: string | null;
  room_id: string | null;
  audience_count: number | null;
};

type GroupDeliverySummary = { delivered: number; total: number };

async function loadGroupDeliverySummaries(db: Db, messageIds: number[]): Promise<Map<number, GroupDeliverySummary>> {
  const map = new Map<number, GroupDeliverySummary>();
  if (!messageIds.length) return map;
  const r = await db.query<{ message_id: string; delivered: string; total: string; audience: string | null }>(
    `SELECT m.id::text AS message_id,
            COUNT(*) FILTER (WHERE d.status IN ('delivered', 'read'))::text AS delivered,
            COUNT(*)::text AS total,
            m.audience_count::text AS audience
       FROM agent_chat_messages m
       LEFT JOIN agent_chat_deliveries d ON d.message_id = m.id
      WHERE m.id = ANY($1::bigint[])
      GROUP BY m.id, m.audience_count`,
    [messageIds],
  );
  for (const row of r.rows) {
    const id = Number(row.message_id);
    const total = Number(row.audience ?? row.total ?? 0);
    map.set(id, { delivered: Number(row.delivered ?? 0), total });
  }
  return map;
}

function serializeMessage(
  row: MessageRow,
  options: {
    showDmDelivery: boolean;
    inGroupChat: boolean;
    groupDelivery?: GroupDeliverySummary;
  },
): Record<string, unknown> {
  const authorAgentDeleted = Boolean(row.agent_deleted);
  const author =
    row.author_user_id != null
      ? { kind: "admin", name: row.admin_name ?? "Вы" }
      : {
          kind: "agent",
          code: row.agent_code ?? "",
          name: row.agent_name ?? "Агент",
          deleted: authorAgentDeleted,
        };
  const out: Record<string, unknown> = {
    id: row.id,
    text: row.text,
    needs_reply: row.needs_reply,
    created_at: row.created_at.toISOString(),
    author,
  };
  if (row.room_id && row.room_name && options.showDmDelivery && row.author_user_id != null) {
    out.group_name = row.room_name;
  }
  if (options.showDmDelivery && row.author_user_id != null && row.delivery_status) {
    out.delivery_status = row.delivery_status;
  }
  if (options.inGroupChat && row.author_user_id != null && options.groupDelivery) {
    const { delivered, total } = options.groupDelivery;
    if (total > 0 && delivered === 0) {
      out.delivery_status = "queued";
    } else if (total > 0) {
      out.group_delivery = { delivered, total };
    }
  }
  return out;
}

function agentMessageChannelFields(row: MessageRow): { channel: "dm" | "room"; room: string | null } {
  if (row.room_id != null || row.room_code) return { channel: "room", room: row.room_code };
  return { channel: "dm", room: null };
}

function serializeAgentApiMessage(row: MessageRow): Record<string, unknown> {
  const base = serializeMessage(row, { showDmDelivery: false, inGroupChat: false });
  const ch = agentMessageChannelFields(row);
  return { ...base, channel: ch.channel, room: ch.room };
}

const ADMIN_MESSAGE_SELECT = `
  SELECT m.id::text, m.text, m.needs_reply, m.created_at, m.author_user_id::text, m.author_agent_id::text,
         m.room_id::text, m.dm_agent_id::text, m.audience_count,
         u.full_name AS admin_name, a.code AS agent_code, a.name AS agent_name,
         (a.id IS NOT NULL AND a.deleted_at IS NOT NULL) AS agent_deleted,
         r.code AS room_code, r.name AS room_name`;

export async function listAdminMessages(
  db: Db,
  userId: string,
  input: { roomCode?: string; agentCode?: string; before?: number; limit: number },
): Promise<{ items: Record<string, unknown>[] }> {
  const limit = input.limit;
  let rows: MessageRow[] = [];

  if (input.roomCode) {
    const room = await getRoomByCode(db, input.roomCode);
    if (!room || room.deleted_at || room.archived_at) throw new AgentChatNotFoundError();
    const params: unknown[] = [room.id];
    let where = `m.room_id = $1::uuid`;
    if (input.before) {
      params.push(input.before);
      where += ` AND m.id < $${params.length}`;
    }
    params.push(limit);
    const r = await db.query<MessageRow>(
      `${ADMIN_MESSAGE_SELECT}, NULL::text AS delivery_status
         FROM agent_chat_messages m
         LEFT JOIN users u ON u.id = m.author_user_id
         LEFT JOIN agent_chat_agents a ON a.id = m.author_agent_id
         LEFT JOIN agent_chat_rooms r ON r.id = m.room_id
        WHERE ${where}
        ORDER BY m.id DESC
        LIMIT $${params.length}`,
      params,
    );
    rows = r.rows;
    const adminIds = rows.filter((x) => x.author_user_id != null).map((x) => Number(x.id));
    const summaries = await loadGroupDeliverySummaries(db, adminIds);
    const items = rows.reverse().map((row) =>
      serializeMessage(row, {
        showDmDelivery: false,
        inGroupChat: true,
        groupDelivery: summaries.get(Number(row.id)),
      }),
    );
    void userId;
    return { items };
  }

  if (input.agentCode) {
    const agent = await getAgentByCode(db, input.agentCode);
    if (!agent) throw new AgentChatNotFoundError();
    const params: unknown[] = [agent.id, agent.id];
    let where = `(m.dm_agent_id = $1::uuid OR (
      m.room_id IN (SELECT room_id FROM agent_chat_room_members WHERE agent_id = $1::uuid)
      AND m.author_user_id IS NOT NULL
    ))`;
    if (input.before) {
      params.push(input.before);
      where += ` AND m.id < $${params.length}`;
    }
    params.push(limit);
    const r = await db.query<MessageRow>(
      `${ADMIN_MESSAGE_SELECT},
              d.status AS delivery_status
         FROM agent_chat_messages m
         LEFT JOIN users u ON u.id = m.author_user_id
         LEFT JOIN agent_chat_agents a ON a.id = m.author_agent_id
         LEFT JOIN agent_chat_rooms r ON r.id = m.room_id
         LEFT JOIN agent_chat_deliveries d ON d.message_id = m.id AND d.agent_id = $2::uuid
        WHERE ${where}
        ORDER BY m.id DESC
        LIMIT $${params.length}`,
      params,
    );
    rows = r.rows;
    const items = rows.reverse().map((row) =>
      serializeMessage(row, { showDmDelivery: true, inGroupChat: false }),
    );
    void userId;
    return { items };
  }

  return { items: [] };
}

export class AgentChatNotFoundError extends Error {
  constructor() {
    super("Not found");
    this.name = "AgentChatNotFoundError";
  }
}

export class AgentChatConflictError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
    this.name = "AgentChatConflictError";
  }
}

export class AgentChatGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentChatGoneError";
  }
}

async function insertDeliveries(db: Db, messageId: number, agentIds: string[]): Promise<number[]> {
  const ids: number[] = [];
  for (const agentId of agentIds) {
    const ins = await db.query<{ id: string }>(
      `INSERT INTO agent_chat_deliveries (message_id, agent_id)
       VALUES ($1, $2::uuid)
       ON CONFLICT (message_id, agent_id) DO NOTHING
       RETURNING id::text`,
      [messageId, agentId],
    );
    if (ins.rows[0]) ids.push(Number(ins.rows[0].id));
  }
  return ids;
}

async function roomMemberAgentIds(db: Db, roomId: string): Promise<string[]> {
  const r = await db.query<{ agent_id: string }>(
    `SELECT rm.agent_id::text
       FROM agent_chat_room_members rm
       JOIN agent_chat_agents a ON a.id = rm.agent_id
      WHERE rm.room_id = $1::uuid AND a.deleted_at IS NULL`,
    [roomId],
  );
  return r.rows.map((x) => x.agent_id);
}

function assertRoomPostable(room: NonNullable<Awaited<ReturnType<typeof getRoomByCode>>>): void {
  if (room.archived_at || room.deleted_at) throw new AgentChatGoneError("Группа удалена.");
}

export async function adminPostMessage(
  pool: Pool,
  userId: string,
  adminName: string,
  input: { roomCode?: string; agentCode?: string; text: string },
): Promise<{ id: string }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let messageId: number;
    let deliveryAgentIds: string[] = [];

    if (input.agentCode) {
      const agent = await getAgentByCode(client, input.agentCode);
      if (!agent) throw new AgentChatNotFoundError();
      const ins = await client.query<{ id: string }>(
        `INSERT INTO agent_chat_messages (dm_agent_id, author_user_id, text)
         VALUES ($1::uuid, $2::uuid, $3)
         RETURNING id::text`,
        [agent.id, userId, input.text],
      );
      messageId = Number(ins.rows[0]!.id);
      deliveryAgentIds = [agent.id];
    } else if (input.roomCode) {
      const room = await getRoomByCode(client, input.roomCode);
      if (!room) throw new AgentChatNotFoundError();
      assertRoomPostable(room);
      deliveryAgentIds = await roomMemberAgentIds(client, room.id);
      const ins = await client.query<{ id: string }>(
        `INSERT INTO agent_chat_messages (room_id, author_user_id, text, audience_count)
         VALUES ($1::uuid, $2::uuid, $3, $4)
         RETURNING id::text`,
        [room.id, userId, input.text, deliveryAgentIds.length],
      );
      messageId = Number(ins.rows[0]!.id);
    } else {
      throw new Error("target");
    }

    const deliveryIds = await insertDeliveries(client, messageId, deliveryAgentIds);
    await client.query("COMMIT");
    for (const did of deliveryIds) deliverAgentChatSoon(pool, did);
    void adminName;
    return { id: String(messageId) };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

async function upsertAdminRead(
  db: Db,
  userId: string,
  input: { roomId: string | null; dmAgentId: string | null; upToId: number },
): Promise<void> {
  const updated =
    input.roomId != null
      ? await db.query(
          `UPDATE agent_chat_admin_reads
              SET last_read_message_id = GREATEST(last_read_message_id, $3), updated_at = NOW()
            WHERE user_id = $1::uuid AND room_id = $2::uuid AND dm_agent_id IS NULL`,
          [userId, input.roomId, input.upToId],
        )
      : await db.query(
          `UPDATE agent_chat_admin_reads
              SET last_read_message_id = GREATEST(last_read_message_id, $3), updated_at = NOW()
            WHERE user_id = $1::uuid AND dm_agent_id = $2::uuid AND room_id IS NULL`,
          [userId, input.dmAgentId, input.upToId],
        );
  if ((updated.rowCount ?? 0) > 0) return;
  await db.query(
    `INSERT INTO agent_chat_admin_reads (user_id, room_id, dm_agent_id, last_read_message_id)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4)`,
    [userId, input.roomId, input.dmAgentId, input.upToId],
  );
}

export async function adminMarkRead(
  db: Db,
  userId: string,
  input: { roomCode?: string; agentCode?: string; upToId: number },
): Promise<void> {
  if (input.roomCode) {
    const room = await getRoomByCode(db, input.roomCode);
    if (!room || room.deleted_at || room.archived_at) throw new AgentChatNotFoundError();
    await upsertAdminRead(db, userId, { roomId: room.id, dmAgentId: null, upToId: input.upToId });
    return;
  }
  if (input.agentCode) {
    const agent = await getAgentByCode(db, input.agentCode);
    if (!agent) throw new AgentChatNotFoundError();
    await upsertAdminRead(db, userId, { roomId: null, dmAgentId: agent.id, upToId: input.upToId });
  }
}

async function isAgentCodeTaken(db: Db, code: string): Promise<boolean> {
  if (RESERVED_AGENT_CODES.has(code)) return true;
  const r = await db.query(
    `SELECT 1 FROM agent_chat_agents WHERE code = $1 AND deleted_at IS NULL
      UNION ALL SELECT 1 FROM ork_agents WHERE code = $1 LIMIT 1`,
    [code],
  );
  return (r.rowCount ?? 0) > 0;
}

async function newAgentCode(db: Db): Promise<string> {
  for (let i = 0; i < 16; i += 1) {
    const code = `a_${crypto.randomBytes(6).toString("hex")}`;
    if (!(await isAgentCodeTaken(db, code))) return code;
  }
  throw new Error("code");
}

function rowToConnectProfile(
  row: AgentRow & { signal_webhook_url?: string | null; signal_webhook_token_enc?: string | null },
): AgentConnectProfile {
  const signalConfigured = Boolean(row.signal_webhook_url && row.signal_webhook_token_enc);
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    role_note: row.role_note,
    when_to_call: row.when_to_call,
    builtin: row.builtin,
    ork_linked: row.ork_linked,
    ork_team: row.ork_team,
    perm_read_claims: row.perm_read_claims,
    perm_write_stage_chat: row.perm_write_stage_chat,
    perm_give_conclusion: row.perm_give_conclusion,
    signal_configured: signalConfigured,
  };
}

export function parseConnectFormBody(body: unknown): AgentConnectInput {
  const o = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const perms = parseConnectPermissions(o);
  const signal_url = parseOptionalSignalUrl(o.signal_url ?? o.url);
  const signal_token = parseOptionalSignalToken(o.signal_token ?? o.token);
  validateConnectSignalPair(signal_url, signal_token);
  return {
    name: parseAgentName(o.name),
    role_note: parseAgentProfileText(o.role_note, "Чем занимается", 2000, true),
    when_to_call: parseAgentProfileText(o.when_to_call, "Когда его звать", 2000, true),
    ...perms,
    signal_url,
    signal_token,
  };
}

async function runAgentConnectTx<T>(db: Db, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (typeof (db as Pool).connect === "function") {
    const client = await (db as Pool).connect();
    try {
      await client.query("BEGIN");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  return fn(db as PoolClient);
}

function prepareConnectSignal(input: AgentConnectInput, env: NodeJS.ProcessEnv): void {
  validateConnectSignalPair(input.signal_url ?? null, input.signal_token ?? null);
  if (input.signal_url && input.signal_token) {
    if (!isAgentChatSignalSecretConfigured(env)) {
      throw new AgentChatValidationError(missingAgentChatSignalSecretMessage());
    }
    parseAgentSignalWebhookUrl(input.signal_url, env);
  }
}

export async function buildAgentConnectInstruction(db: Db, agentId: string): Promise<string> {
  const r = await db.query<
    AgentRow & { signal_webhook_url: string | null; signal_webhook_token_enc: string | null }
  >(
    `SELECT ${AGENT_ROW_SQL}, signal_webhook_url, signal_webhook_token_enc
       FROM agent_chat_agents WHERE id = $1::uuid AND deleted_at IS NULL`,
    [agentId],
  );
  const row = r.rows[0];
  if (!row) throw new AgentChatNotFoundError();
  if (row.builtin) throw new AgentChatConflictError("Для встроенного агента инструкция не формируется.", 409);
  return buildAgentInstruction(rowToConnectProfile(row), { origin: loadOrkConfig().publicOrigin });
}

async function newGroupCode(db: Db): Promise<string> {
  for (let i = 0; i < 8; i += 1) {
    const code = `g_${crypto.randomBytes(6).toString("hex")}`;
    const r = await db.query(`SELECT 1 FROM agent_chat_rooms WHERE code = $1`, [code]);
    if (!r.rowCount) return code;
  }
  throw new Error("code");
}

async function resolveMemberIds(db: Db, codes: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const code of codes) {
    const agent = await getAgentByCode(db, code);
    if (!agent) throw new AgentChatNotFoundError();
    ids.push(agent.id);
  }
  return ids;
}

export async function adminCreateConnectAgent(
  db: Db,
  input: AgentConnectInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ id: string; code: string; name: string; api_key: string; agent: AgentConnectProfile }> {
  prepareConnectSignal(input, env);
  const dup = await db.query(
    `SELECT 1 FROM agent_chat_agents WHERE lower(name) = lower($1) AND deleted_at IS NULL`,
    [input.name],
  );
  if (dup.rowCount) throw new AgentChatConflictError("Агент с таким именем уже есть.", 422);

  const apiKey = generateAgentApiKey();
  const code = await newAgentCode(db);
  try {
    const created = await runAgentConnectTx(db, async (conn) => {
      const r = await conn.query<{ id: string }>(
        `INSERT INTO agent_chat_agents (
           code, name, role_note, when_to_call, builtin, api_key_hash,
           ork_linked, ork_team, perm_read_claims, perm_write_stage_chat, perm_give_conclusion
         ) VALUES ($1, $2, $3, $4, false, $5, TRUE, $6, $7, $8, $9)
         RETURNING id::text`,
        [
          code,
          input.name,
          input.role_note,
          input.when_to_call,
          hashAgentApiKey(apiKey),
          input.ork_team,
          input.perm_read_claims,
          input.perm_write_stage_chat,
          input.perm_give_conclusion,
        ],
      );
      const id = r.rows[0]!.id;
      await syncOrkTeamRow(conn, code, input.name, input);
      if (input.signal_url && input.signal_token) {
        await applyAgentSignal(conn, id, input.signal_url, input.signal_token, env);
      }
      return id;
    });
    const agentRow = await getAgentById(db, created);
    if (!agentRow) throw new AgentChatNotFoundError();
    return {
      id: created,
      code,
      name: input.name,
      api_key: apiKey,
      agent: rowToConnectProfile(agentRow),
    };
  } catch (e) {
    if (isPgUniqueViolation(e)) throw new AgentChatConflictError("Агент с таким именем уже есть.", 422);
    throw e;
  }
}

async function applyAgentSignal(
  db: Db,
  agentId: string,
  urlRaw: string,
  token: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (!isAgentChatSignalSecretConfigured(env)) {
    throw new AgentChatValidationError(missingAgentChatSignalSecretMessage());
  }
  const url = parseAgentSignalWebhookUrl(urlRaw, env);
  const enc = encryptAgentChatSignalToken(token, env);
  await db.query(
    `UPDATE agent_chat_agents
        SET signal_webhook_url = $2,
            signal_webhook_token_enc = $3,
            signal_last_delivery_at = NULL,
            signal_last_delivery_error = NULL
      WHERE id = $1::uuid AND deleted_at IS NULL AND NOT builtin`,
    [agentId, url, enc],
  );
}

export async function adminUpdateConnectAgent(
  db: Db,
  agentId: string,
  input: AgentConnectInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ id: string; code: string; name: string; agent: AgentConnectProfile }> {
  prepareConnectSignal(input, env);
  const existing = await getAgentById(db, agentId);
  if (!existing) throw new AgentChatNotFoundError();
  if (existing.builtin) throw new AgentChatConflictError("Встроенного агента менять здесь нельзя.", 409);
  const dup = await db.query(
    `SELECT 1 FROM agent_chat_agents WHERE lower(name) = lower($1) AND deleted_at IS NULL AND id <> $2::uuid`,
    [input.name, agentId],
  );
  if (dup.rowCount) throw new AgentChatConflictError("Агент с таким именем уже есть.", 422);

  await runAgentConnectTx(db, async (conn) => {
    await conn.query(
      `UPDATE agent_chat_agents SET
         name = $2,
         role_note = $3,
         when_to_call = $4,
         ork_linked = TRUE,
         ork_team = $5,
         perm_read_claims = $6,
         perm_write_stage_chat = $7,
         perm_give_conclusion = $8
       WHERE id = $1::uuid AND deleted_at IS NULL AND NOT builtin`,
      [
        agentId,
        input.name,
        input.role_note,
        input.when_to_call,
        input.ork_team,
        input.perm_read_claims,
        input.perm_write_stage_chat,
        input.perm_give_conclusion,
      ],
    );
    await syncOrkTeamRow(conn, existing.code, input.name, input);
    if (input.signal_url && input.signal_token) {
      await applyAgentSignal(conn, agentId, input.signal_url, input.signal_token, env);
    }
  });
  const agentRow = await getAgentById(db, agentId);
  if (!agentRow) throw new AgentChatNotFoundError();
  return { id: agentId, code: existing.code, name: input.name, agent: rowToConnectProfile(agentRow) };
}

/** @deprecated use adminCreateConnectAgent */
export async function adminCreateAgent(db: Db, _userId: string, name: string) {
  return adminCreateConnectAgent(db, {
    name: parseAgentName(name),
    role_note: "",
    when_to_call: "",
    ork_team: true,
    perm_read_claims: true,
    perm_write_stage_chat: false,
    perm_give_conclusion: true,
  });
}

export async function adminRegenerateAgentKey(db: Db, agentId: string): Promise<{ api_key: string; code: string; name: string }> {
  const agent = await getAgentById(db, agentId);
  if (!agent) throw new AgentChatNotFoundError();
  if (agent.builtin) throw new AgentChatConflictError("Встроенный агент не поддерживает смену ключа.", 409);
  const apiKey = generateAgentApiKey();
  await db.query(`UPDATE agent_chat_agents SET api_key_hash = $2 WHERE id = $1::uuid`, [agentId, hashAgentApiKey(apiKey)]);
  return { api_key: apiKey, code: agent.code, name: agent.name };
}

export async function adminDeleteAgent(db: Db, agentId: string): Promise<void> {
  const agent = await getAgentById(db, agentId);
  if (!agent) throw new AgentChatNotFoundError();
  if (agent.builtin) throw new AgentChatConflictError("Встроенного агента удалить нельзя.", 409);
  await db.query(
    `UPDATE agent_chat_agents
        SET deleted_at = NOW(),
            api_key_hash = NULL,
            signal_webhook_url = NULL,
            signal_webhook_token_enc = NULL
      WHERE id = $1::uuid`,
    [agentId],
  );
  await db.query(`DELETE FROM agent_chat_room_members WHERE agent_id = $1::uuid`, [agentId]);
  await deactivateOrkTeamRow(db, agent.code);
}

export async function loadAgentSignalState(db: Db, agentId: string): Promise<AgentSignalState | null> {
  const r = await db.query<{
    builtin: boolean;
    signal_webhook_url: string | null;
    signal_webhook_token_enc: string | null;
    signal_last_delivery_at: Date | null;
    signal_last_delivery_error: string | null;
  }>(
    `SELECT builtin, signal_webhook_url, signal_webhook_token_enc, signal_last_delivery_at, signal_last_delivery_error
       FROM agent_chat_agents WHERE id = $1::uuid AND deleted_at IS NULL`,
    [agentId],
  );
  const row = r.rows[0];
  if (!row || row.builtin) return null;
  return signalStateFromRow(row);
}

export async function adminSaveAgentSignal(
  db: Db,
  agentId: string,
  body: { url?: unknown; token?: unknown },
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: string; name: string; signal: AgentSignalState }> {
  if (!isAgentChatSignalSecretConfigured(env)) {
    throw new AgentChatValidationError(missingAgentChatSignalSecretMessage());
  }
  const agent = await getAgentById(db, agentId);
  if (!agent) throw new AgentChatNotFoundError();
  if (agent.builtin) throw new AgentChatConflictError("Для встроенного агента сигнал не настраивается.", 409);

  const url = parseAgentSignalWebhookUrl(body.url, env);
  const token = parseSignalWebhookToken(body.token);
  let enc: string;
  try {
    enc = encryptAgentChatSignalToken(token, env);
  } catch {
    throw new AgentChatValidationError(missingAgentChatSignalSecretMessage());
  }

  await db.query(
    `UPDATE agent_chat_agents
        SET signal_webhook_url = $2,
            signal_webhook_token_enc = $3,
            signal_last_delivery_at = NULL,
            signal_last_delivery_error = NULL
      WHERE id = $1::uuid AND deleted_at IS NULL AND NOT builtin`,
    [agentId, url, enc],
  );

  const signal = (await loadAgentSignalState(db, agentId))!;
  return { code: agent.code, name: agent.name, signal };
}

export async function adminDisableAgentSignal(
  db: Db,
  agentId: string,
): Promise<{ code: string; name: string; signal: AgentSignalState }> {
  const agent = await getAgentById(db, agentId);
  if (!agent) throw new AgentChatNotFoundError();
  if (agent.builtin) throw new AgentChatConflictError("Для встроенного агента сигнал не настраивается.", 409);

  await db.query(
    `UPDATE agent_chat_agents
        SET signal_webhook_url = NULL,
            signal_webhook_token_enc = NULL,
            signal_last_delivery_at = NULL,
            signal_last_delivery_error = NULL
      WHERE id = $1::uuid AND deleted_at IS NULL AND NOT builtin`,
    [agentId],
  );

  const signal = (await loadAgentSignalState(db, agentId))!;
  return { code: agent.code, name: agent.name, signal };
}

export async function adminCreateGroup(
  pool: Pool,
  name: string,
  memberCodes: string[],
): Promise<{ id: string; code: string; name: string }> {
  const dup = await pool.query(
    `SELECT 1 FROM agent_chat_rooms WHERE lower(name) = lower($1) AND ${ACTIVE_ROOM_SQL}`,
    [name],
  );
  if (dup.rowCount) throw new AgentChatConflictError("Группа с таким названием уже есть.", 422);
  const memberIds = await resolveMemberIds(pool, memberCodes);
  const code = await newGroupCode(pool);
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    const ins = await conn.query<{ id: string }>(
      `INSERT INTO agent_chat_rooms (code, name, note) VALUES ($1, $2, '') RETURNING id::text`,
      [code, name],
    );
    const roomId = ins.rows[0]!.id;
    for (const agentId of memberIds) {
      await conn.query(`INSERT INTO agent_chat_room_members (room_id, agent_id) VALUES ($1::uuid, $2::uuid)`, [
        roomId,
        agentId,
      ]);
    }
    await conn.query("COMMIT");
    return { id: roomId, code, name };
  } catch (e) {
    await conn.query("ROLLBACK");
    if (isPgUniqueViolation(e)) throw new AgentChatConflictError("Группа с таким названием уже есть.", 422);
    throw e;
  } finally {
    conn.release();
  }
}

export async function adminUpdateGroup(
  pool: Pool,
  groupId: string,
  name: string,
  memberCodes: string[],
): Promise<{ id: string; code: string; name: string }> {
  const roomR = await pool.query<{ id: string; code: string; name: string; archived_at: Date | null; deleted_at: Date | null }>(
    `SELECT id::text, code, name, archived_at, deleted_at FROM agent_chat_rooms WHERE id = $1::uuid`,
    [groupId],
  );
  const room = roomR.rows[0];
  if (!room || room.deleted_at || room.archived_at) throw new AgentChatNotFoundError();
  const dup = await pool.query(
    `SELECT 1 FROM agent_chat_rooms WHERE lower(name) = lower($1) AND id <> $2::uuid AND ${ACTIVE_ROOM_SQL}`,
    [name, groupId],
  );
  if (dup.rowCount) throw new AgentChatConflictError("Группа с таким названием уже есть.", 422);
  const memberIds = await resolveMemberIds(pool, memberCodes);

  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    await conn.query(`UPDATE agent_chat_rooms SET name = $2 WHERE id = $1::uuid`, [groupId, name]);
    await conn.query(`DELETE FROM agent_chat_room_members WHERE room_id = $1::uuid`, [groupId]);
    for (const agentId of memberIds) {
      await conn.query(`INSERT INTO agent_chat_room_members (room_id, agent_id) VALUES ($1::uuid, $2::uuid)`, [
        groupId,
        agentId,
      ]);
    }
    await conn.query("COMMIT");
  } catch (e) {
    await conn.query("ROLLBACK");
    if (isPgUniqueViolation(e)) throw new AgentChatConflictError("Группа с таким названием уже есть.", 422);
    throw e;
  } finally {
    conn.release();
  }
  return { id: groupId, code: room.code, name };
}

export async function adminDeleteGroup(db: Db, groupId: string): Promise<void> {
  const roomR = await db.query<{ deleted_at: Date | null; archived_at: Date | null }>(
    `SELECT deleted_at, archived_at FROM agent_chat_rooms WHERE id = $1::uuid`,
    [groupId],
  );
  const room = roomR.rows[0];
  if (!room || room.deleted_at || room.archived_at) throw new AgentChatNotFoundError();
  await db.query(
    `DELETE FROM agent_chat_deliveries d
      USING agent_chat_messages m
     WHERE d.message_id = m.id AND m.room_id = $1::uuid AND d.status = 'queued'`,
    [groupId],
  );
  await db.query(`UPDATE agent_chat_rooms SET deleted_at = NOW() WHERE id = $1::uuid`, [groupId]);
}

export async function agentGetMe(db: Db, agent: AgentRow): Promise<{
  code: string;
  name: string;
  rooms: Array<{ code: string; name: string }>;
}> {
  const r = await db.query<{ code: string; name: string }>(
    `SELECT r.code, r.name
       FROM agent_chat_room_members rm
       JOIN agent_chat_rooms r ON r.id = rm.room_id
      WHERE rm.agent_id = $1::uuid AND r.deleted_at IS NULL AND r.archived_at IS NULL
      ORDER BY r.name`,
    [agent.id],
  );
  return { code: agent.code, name: agent.name, rooms: r.rows };
}

export async function agentIsRoomMember(
  db: Db,
  agentId: string,
  roomCode: string,
  opts?: { includeInactive?: boolean },
): Promise<boolean> {
  const activeSql = opts?.includeInactive ? "" : `AND r.deleted_at IS NULL AND r.archived_at IS NULL`;
  const r = await db.query<{ ok: string }>(
    `SELECT '1' AS ok FROM agent_chat_room_members rm
      JOIN agent_chat_rooms r ON r.id = rm.room_id
     WHERE rm.agent_id = $1::uuid AND r.code = $2 ${activeSql}`,
    [agentId, roomCode],
  );
  return Boolean(r.rows[0]);
}

export async function listAgentMessages(
  db: Db,
  agent: AgentRow,
  afterId: number,
  limit: number,
): Promise<{ items: Array<Record<string, unknown>> }> {
  const r = await db.query<MessageRow & { delivery_id: string | null }>(
    `SELECT m.id::text, m.text, m.needs_reply, m.created_at, m.author_user_id::text, m.author_agent_id::text,
            m.room_id::text, m.dm_agent_id::text, m.audience_count, ar.code AS room_code, ar.name AS room_name,
            u.full_name AS admin_name, aa.code AS agent_code, aa.name AS agent_name,
            (aa.id IS NOT NULL AND aa.deleted_at IS NOT NULL) AS agent_deleted,
            d.id::text AS delivery_id, d.status AS delivery_status
       FROM agent_chat_messages m
       LEFT JOIN users u ON u.id = m.author_user_id
       LEFT JOIN agent_chat_agents aa ON aa.id = m.author_agent_id
       LEFT JOIN agent_chat_rooms ar ON ar.id = m.room_id AND ar.deleted_at IS NULL AND ar.archived_at IS NULL
       LEFT JOIN agent_chat_deliveries d ON d.message_id = m.id AND d.agent_id = $1::uuid
      WHERE m.id > $2
        AND (
          (m.dm_agent_id = $1::uuid AND (m.author_user_id IS NOT NULL OR m.author_agent_id IS DISTINCT FROM $1::uuid))
          OR (m.room_id IN (
                SELECT rm.room_id FROM agent_chat_room_members rm
                  JOIN agent_chat_rooms gr ON gr.id = rm.room_id
                 WHERE rm.agent_id = $1::uuid AND gr.deleted_at IS NULL AND gr.archived_at IS NULL
              )
              AND (m.author_agent_id IS NULL OR m.author_agent_id IS DISTINCT FROM $1::uuid))
        )
      ORDER BY m.id ASC
      LIMIT $3`,
    [agent.id, afterId, limit],
  );

  const deliveredIds: number[] = [];
  for (const row of r.rows) {
    if (row.delivery_id && row.delivery_status === "queued") {
      deliveredIds.push(Number(row.delivery_id));
    }
  }
  if (deliveredIds.length) {
    await db.query(
      `UPDATE agent_chat_deliveries
          SET status = 'delivered', delivered_at = COALESCE(delivered_at, NOW())
        WHERE id = ANY($1::bigint[]) AND status = 'queued'`,
      [deliveredIds],
    );
  }

  const items = r.rows.map((row) => serializeAgentApiMessage(row));
  return { items };
}

export async function agentPostMessage(
  pool: Pool,
  agent: AgentRow,
  input: { channel: "dm" | "room"; roomCode?: string; text: string; needsReply?: boolean },
): Promise<{ id: string }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let messageId: number;

    if (input.channel === "dm") {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO agent_chat_messages (dm_agent_id, author_agent_id, text, needs_reply)
         VALUES ($1::uuid, $1::uuid, $2, $3)
         RETURNING id::text`,
        [agent.id, input.text, Boolean(input.needsReply)],
      );
      messageId = Number(ins.rows[0]!.id);

      await client.query(
        `UPDATE agent_chat_deliveries d
            SET status = 'read', read_at = COALESCE(read_at, NOW())
           FROM agent_chat_messages m
          WHERE d.agent_id = $1::uuid AND d.message_id = m.id
            AND m.dm_agent_id = $1::uuid AND m.author_user_id IS NOT NULL
            AND m.id < $2 AND d.status IN ('queued', 'delivered')`,
        [agent.id, messageId],
      );
    } else {
      const roomCode = input.roomCode?.trim();
      if (!roomCode) throw new Error("room");
      const room = await getRoomByCode(client, roomCode);
      if (!room || !(await agentIsRoomMember(client, agent.id, roomCode, { includeInactive: true }))) {
        throw new AgentChatNotFoundError();
      }
      assertRoomPostable(room);
      const ins = await client.query<{ id: string }>(
        `INSERT INTO agent_chat_messages (room_id, author_agent_id, text, needs_reply)
         VALUES ($1::uuid, $2::uuid, $3, $4)
         RETURNING id::text`,
        [room.id, agent.id, input.text, Boolean(input.needsReply)],
      );
      messageId = Number(ins.rows[0]!.id);
    }

    await client.query("COMMIT");
    return { id: String(messageId) };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function agentMarkMessageRead(db: Db, agent: AgentRow, messageId: number): Promise<void> {
  const r = await db.query<{ ok: string }>(
    `UPDATE agent_chat_deliveries d
        SET status = 'read', read_at = COALESCE(read_at, NOW())
       FROM agent_chat_messages m
      WHERE d.message_id = $1 AND d.agent_id = $2::uuid AND m.id = d.message_id
        AND (
          (m.dm_agent_id = $2::uuid AND m.author_user_id IS NOT NULL)
          OR (m.room_id IN (SELECT room_id FROM agent_chat_room_members WHERE agent_id = $2::uuid)
              AND (m.author_agent_id IS NULL OR m.author_agent_id IS DISTINCT FROM $2::uuid))
        )
      RETURNING '1' AS ok`,
    [messageId, agent.id],
  );
  if (!r.rows[0]) throw new AgentChatNotFoundError();
}

export function deliveryStatusLabel(status: string): string {
  if (status === "read") return "Прочитано";
  if (status === "delivered") return "Доставлено";
  return "В очереди";
}