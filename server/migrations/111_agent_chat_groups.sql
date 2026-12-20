-- Agent chat part 2: groups UI, custom agent keys, archive legacy rooms.

ALTER TABLE agent_chat_agents
  ADD COLUMN IF NOT EXISTS api_key_hash TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS agent_chat_agents_api_key_hash_uq
  ON agent_chat_agents (api_key_hash)
  WHERE api_key_hash IS NOT NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS agent_chat_agents_name_ci_uq
  ON agent_chat_agents (lower(name))
  WHERE deleted_at IS NULL;

ALTER TABLE agent_chat_rooms
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS agent_chat_rooms_name_ci_uq
  ON agent_chat_rooms (lower(name))
  WHERE deleted_at IS NULL AND archived_at IS NULL;

ALTER TABLE agent_chat_messages
  ADD COLUMN IF NOT EXISTS audience_count INT;

UPDATE agent_chat_rooms
   SET archived_at = COALESCE(archived_at, NOW())
 WHERE code IN ('ork', 'proto');

UPDATE agent_chat_rooms
   SET name = 'Все агенты',
       note = ''
 WHERE code = 'general';