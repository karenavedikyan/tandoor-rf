import type { Pool, PoolClient } from "pg";
import { formatAgentConnectionStatus, isAgentOnline } from "./presence";
import { deliverAgentChatSoon } from "./webhook";

type Db = Pool | PoolClient;

export type AgentRow = {
  id: string;
  code: string;
  name: string;
  role_note: string;
  builtin: boolean;
  last_seen_at: Date | null;
};

export async function getAgentByCode(db: Db, code: string): Promise<AgentRow | null> {
  const r = await db.query<AgentRow>(
    `SELECT id::text, code, name, role_note, builtin, last_seen_at
       FROM agent_chat_agents WHERE code = $1 AND deleted_at IS NULL`,
    [code],
  );
  return r.rows[0] ?? null;
}

export async function getRoomByCode(db: Db, code: string): Promise<{ id: string; code: string; name: string; note: string } | null> {
  const r = await db.query<{ id: string; code: string; name: string; note: string }>(
    `SELECT id::text, code, name, note FROM agent_chat_rooms WHERE code = $1`,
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

export async function buildAdminState(db: Db, userId: string): Promise<{
  rooms: Array<{
    code: string;
    name: string;
    note: string;
    unread: number;
    members: Array<{ code: string; name: string }>;
  }>;
  agents: Array<{
    code: string;
    name: string;
    role_note: string;
    connection: string;
    online: boolean;
    unread: number;
  }>;
}> {
  const roomsR = await db.query<{ id: string; code: string; name: string; note: string }>(
    `SELECT id::text, code, name, note FROM agent_chat_rooms ORDER BY code`,
  );
  const agentsR = await db.query<AgentRow>(
    `SELECT id::text, code, name, role_note, builtin, last_seen_at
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

  const rooms = [];
  for (const room of roomsR.rows) {
    const lastRead = await getAdminLastRead(db, userId, room.id, null);
    const unreadR = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM agent_chat_messages m
        WHERE m.room_id = $1::uuid AND m.id > $2 AND m.author_agent_id IS NOT NULL`,
      [room.id, lastRead],
    );
    rooms.push({
      code: room.code,
      name: room.name,
      note: room.note,
      unread: Number(unreadR.rows[0]?.c ?? 0),
      members: membersByRoom.get(room.id) ?? [],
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
    agents.push({
      code: a.code,
      name: a.name,
      role_note: a.role_note,
      connection: formatAgentConnectionStatus(a.last_seen_at),
      online: isAgentOnline(a.last_seen_at),
      unread: Number(unreadR.rows[0]?.c ?? 0),
    });
  }

  return { rooms, agents };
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
  delivery_status: string | null;
  room_code: string | null;
  dm_agent_id: string | null;
  room_id: string | null;
};

function serializeMessage(row: MessageRow, options: { showDelivery: boolean }): Record<string, unknown> {
  const author =
    row.author_user_id != null
      ? { kind: "admin", name: row.admin_name ?? "Вы" }
      : { kind: "agent", code: row.agent_code ?? "", name: row.agent_name ?? "Агент" };
  const out: Record<string, unknown> = {
    id: row.id,
    text: row.text,
    needs_reply: row.needs_reply,
    created_at: row.created_at.toISOString(),
    author,
  };
  if (options.showDelivery && row.author_user_id != null && row.delivery_status) {
    out.delivery_status = row.delivery_status;
  }
  return out;
}

function agentMessageChannelFields(row: MessageRow): { channel: "dm" | "room"; room: string | null } {
  if (row.room_id != null || row.room_code) return { channel: "room", room: row.room_code };
  return { channel: "dm", room: null };
}

function serializeAgentApiMessage(row: MessageRow): Record<string, unknown> {
  const base = serializeMessage(row, { showDelivery: false });
  const ch = agentMessageChannelFields(row);
  return { ...base, channel: ch.channel, room: ch.room };
}

export async function listAdminMessages(
  db: Db,
  userId: string,
  input: { roomCode?: string; agentCode?: string; before?: number; limit: number },
): Promise<{ items: Record<string, unknown>[] }> {
  const limit = input.limit;
  const showDelivery = Boolean(input.agentCode);
  let rows: MessageRow[] = [];

  if (input.roomCode) {
    const room = await getRoomByCode(db, input.roomCode);
    if (!room) throw new AgentChatNotFoundError();
    const params: unknown[] = [room.id];
    let where = `m.room_id = $1::uuid`;
    if (input.before) {
      params.push(input.before);
      where += ` AND m.id < $${params.length}`;
    }
    params.push(limit);
    const r = await db.query<MessageRow>(
      `SELECT m.id::text, m.text, m.needs_reply, m.created_at, m.author_user_id::text, m.author_agent_id::text,
              u.full_name AS admin_name, a.code AS agent_code, a.name AS agent_name, NULL::text AS delivery_status
         FROM agent_chat_messages m
         LEFT JOIN users u ON u.id = m.author_user_id
         LEFT JOIN agent_chat_agents a ON a.id = m.author_agent_id
        WHERE ${where}
        ORDER BY m.id DESC
        LIMIT $${params.length}`,
      params,
    );
    rows = r.rows;
  } else if (input.agentCode) {
    const agent = await getAgentByCode(db, input.agentCode);
    if (!agent) throw new AgentChatNotFoundError();
    const params: unknown[] = [agent.id, agent.id];
    let where = `m.dm_agent_id = $1::uuid`;
    if (input.before) {
      params.push(input.before);
      where += ` AND m.id < $${params.length}`;
    }
    params.push(limit);
    const r = await db.query<MessageRow>(
      `SELECT m.id::text, m.text, m.needs_reply, m.created_at, m.author_user_id::text, m.author_agent_id::text,
              u.full_name AS admin_name, a.code AS agent_code, a.name AS agent_name,
              d.status AS delivery_status
         FROM agent_chat_messages m
         LEFT JOIN users u ON u.id = m.author_user_id
         LEFT JOIN agent_chat_agents a ON a.id = m.author_agent_id
         LEFT JOIN agent_chat_deliveries d ON d.message_id = m.id AND d.agent_id = $2::uuid
        WHERE ${where}
        ORDER BY m.id DESC
        LIMIT $${params.length}`,
      params,
    );
    rows = r.rows;
  }

  const items = rows.reverse().map((row) => serializeMessage(row, { showDelivery }));
  void userId;
  return { items };
}

export class AgentChatNotFoundError extends Error {
  constructor() {
    super("Not found");
    this.name = "AgentChatNotFoundError";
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
    `SELECT agent_id::text FROM agent_chat_room_members WHERE room_id = $1::uuid`,
    [roomId],
  );
  return r.rows.map((x) => x.agent_id);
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
      const ins = await client.query<{ id: string }>(
        `INSERT INTO agent_chat_messages (room_id, author_user_id, text)
         VALUES ($1::uuid, $2::uuid, $3)
         RETURNING id::text`,
        [room.id, userId, input.text],
      );
      messageId = Number(ins.rows[0]!.id);
      deliveryAgentIds = await roomMemberAgentIds(client, room.id);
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
    if (!room) throw new AgentChatNotFoundError();
    await upsertAdminRead(db, userId, { roomId: room.id, dmAgentId: null, upToId: input.upToId });
    return;
  }
  if (input.agentCode) {
    const agent = await getAgentByCode(db, input.agentCode);
    if (!agent) throw new AgentChatNotFoundError();
    await upsertAdminRead(db, userId, { roomId: null, dmAgentId: agent.id, upToId: input.upToId });
  }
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
      WHERE rm.agent_id = $1::uuid
      ORDER BY r.code`,
    [agent.id],
  );
  return { code: agent.code, name: agent.name, rooms: r.rows };
}

export async function agentIsRoomMember(db: Db, agentId: string, roomCode: string): Promise<boolean> {
  const r = await db.query<{ ok: string }>(
    `SELECT '1' AS ok FROM agent_chat_room_members rm
      JOIN agent_chat_rooms r ON r.id = rm.room_id
     WHERE rm.agent_id = $1::uuid AND r.code = $2`,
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
            m.room_id::text, m.dm_agent_id::text, ar.code AS room_code,
            u.full_name AS admin_name, aa.code AS agent_code, aa.name AS agent_name,
            d.id::text AS delivery_id, d.status AS delivery_status
       FROM agent_chat_messages m
       LEFT JOIN users u ON u.id = m.author_user_id
       LEFT JOIN agent_chat_agents aa ON aa.id = m.author_agent_id
       LEFT JOIN agent_chat_rooms ar ON ar.id = m.room_id
       LEFT JOIN agent_chat_deliveries d ON d.message_id = m.id AND d.agent_id = $1::uuid
      WHERE m.id > $2
        AND (
          (m.dm_agent_id = $1::uuid AND (m.author_user_id IS NOT NULL OR m.author_agent_id IS DISTINCT FROM $1::uuid))
          OR (m.room_id IN (SELECT room_id FROM agent_chat_room_members WHERE agent_id = $1::uuid)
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
      if (!room || !(await agentIsRoomMember(client, agent.id, roomCode))) throw new AgentChatNotFoundError();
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
  return "В очереди: агент получит при подключении";
}