UPDATE agent_chat_rooms
   SET name = 'Общее',
       note = 'Объявления и вопросы для всех агентов',
       archived_at = NULL
 WHERE code = 'general';

UPDATE agent_chat_rooms SET archived_at = NULL WHERE code IN ('ork', 'proto');

ALTER TABLE agent_chat_messages DROP COLUMN IF EXISTS audience_count;

DROP INDEX IF EXISTS agent_chat_rooms_name_ci_uq;
ALTER TABLE agent_chat_rooms
  DROP COLUMN IF EXISTS deleted_at,
  DROP COLUMN IF EXISTS archived_at;

DROP INDEX IF EXISTS agent_chat_agents_name_ci_uq;
DROP INDEX IF EXISTS agent_chat_agents_api_key_hash_uq;
ALTER TABLE agent_chat_agents DROP COLUMN IF EXISTS api_key_hash;