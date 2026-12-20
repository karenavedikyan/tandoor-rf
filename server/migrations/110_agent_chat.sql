-- Agent chat (admin ↔ built-in agents): rooms, DMs, delivery queue.
-- Additive only.

CREATE TABLE IF NOT EXISTS agent_chat_agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  role_note TEXT NOT NULL DEFAULT '',
  builtin BOOLEAN NOT NULL DEFAULT false,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_chat_agents_code_uq
  ON agent_chat_agents (code)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS agent_chat_rooms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_chat_room_members (
  room_id UUID NOT NULL REFERENCES agent_chat_rooms (id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agent_chat_agents (id) ON DELETE CASCADE,
  PRIMARY KEY (room_id, agent_id)
);

CREATE TABLE IF NOT EXISTS agent_chat_messages (
  id BIGSERIAL PRIMARY KEY,
  room_id UUID REFERENCES agent_chat_rooms (id),
  dm_agent_id UUID REFERENCES agent_chat_agents (id),
  author_user_id UUID REFERENCES users (id),
  author_agent_id UUID REFERENCES agent_chat_agents (id),
  text TEXT NOT NULL,
  needs_reply BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_chat_messages_target_chk CHECK (
    (room_id IS NOT NULL AND dm_agent_id IS NULL)
    OR (room_id IS NULL AND dm_agent_id IS NOT NULL)
  ),
  CONSTRAINT agent_chat_messages_author_chk CHECK (
    (author_user_id IS NOT NULL AND author_agent_id IS NULL)
    OR (author_user_id IS NULL AND author_agent_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS agent_chat_messages_room_id_id_idx
  ON agent_chat_messages (room_id, id DESC)
  WHERE room_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS agent_chat_messages_dm_agent_id_id_idx
  ON agent_chat_messages (dm_agent_id, id DESC)
  WHERE dm_agent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_chat_deliveries (
  id BIGSERIAL PRIMARY KEY,
  message_id BIGINT NOT NULL REFERENCES agent_chat_messages (id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agent_chat_agents (id),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'delivered', 'read')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (message_id, agent_id)
);

CREATE INDEX IF NOT EXISTS agent_chat_deliveries_due_idx
  ON agent_chat_deliveries (next_attempt_at)
  WHERE status = 'queued';

CREATE TABLE IF NOT EXISTS agent_chat_admin_reads (
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  room_id UUID REFERENCES agent_chat_rooms (id) ON DELETE CASCADE,
  dm_agent_id UUID REFERENCES agent_chat_agents (id) ON DELETE CASCADE,
  last_read_message_id BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_chat_admin_reads_target_chk CHECK (
    (room_id IS NOT NULL AND dm_agent_id IS NULL)
    OR (room_id IS NULL AND dm_agent_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_chat_admin_reads_room_uq
  ON agent_chat_admin_reads (user_id, room_id)
  WHERE dm_agent_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS agent_chat_admin_reads_dm_uq
  ON agent_chat_admin_reads (user_id, dm_agent_id)
  WHERE room_id IS NULL;

CREATE TABLE IF NOT EXISTS agent_chat_api_idempotency (
  agent_id UUID NOT NULL REFERENCES agent_chat_agents (id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  route TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INT NOT NULL,
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agent_id, idempotency_key, route)
);

INSERT INTO agent_chat_agents (code, name, role_note, builtin)
SELECT v.code, v.name, v.role_note, true
FROM (VALUES
  ('ork', 'Агент ОРК', 'Ведёт рекламации'),
  ('kb', 'Библиотекарь', 'Ведёт базу знаний')
) AS v(code, name, role_note)
WHERE NOT EXISTS (
  SELECT 1 FROM agent_chat_agents a WHERE a.code = v.code AND a.deleted_at IS NULL
);

INSERT INTO agent_chat_rooms (code, name, note)
VALUES
  ('general', 'Общее', 'Объявления и вопросы для всех агентов'),
  ('ork', 'ОРК', 'Рекламации и переход на рабочий режим'),
  ('proto', 'Прототип', 'Экраны, задания разработчику, проверки')
ON CONFLICT (code) DO NOTHING;

INSERT INTO agent_chat_room_members (room_id, agent_id)
SELECT r.id, a.id
FROM agent_chat_rooms r
CROSS JOIN agent_chat_agents a
WHERE r.code = 'general' AND a.code IN ('ork', 'kb')
  AND NOT EXISTS (
    SELECT 1 FROM agent_chat_room_members m
    WHERE m.room_id = r.id AND m.agent_id = a.id
  );

INSERT INTO agent_chat_room_members (room_id, agent_id)
SELECT r.id, a.id
FROM agent_chat_rooms r
JOIN agent_chat_agents a ON a.code = 'ork'
WHERE r.code = 'ork'
  AND NOT EXISTS (
    SELECT 1 FROM agent_chat_room_members m
    WHERE m.room_id = r.id AND m.agent_id = a.id
  );