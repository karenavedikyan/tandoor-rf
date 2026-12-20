-- Rollback for 111_agent_chat_groups.sql. Safe no-op when columns from 111 are not applied yet
-- (migrate runner applies this file before the up migration alphabetically).

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'agent_chat_messages' AND column_name = 'audience_count'
  ) THEN
    ALTER TABLE agent_chat_messages DROP COLUMN audience_count;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'agent_chat_rooms' AND column_name = 'archived_at'
  ) THEN
    UPDATE agent_chat_rooms
       SET name = 'Общее',
           note = 'Объявления и вопросы для всех агентов',
           archived_at = NULL
     WHERE code = 'general';
    UPDATE agent_chat_rooms SET archived_at = NULL WHERE code IN ('ork', 'proto');
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'agent_chat_rooms' AND column_name = 'deleted_at'
  ) THEN
    ALTER TABLE agent_chat_rooms DROP COLUMN deleted_at;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'agent_chat_rooms' AND column_name = 'archived_at'
  ) THEN
    ALTER TABLE agent_chat_rooms DROP COLUMN archived_at;
  END IF;
END $$;

DROP INDEX IF EXISTS agent_chat_rooms_name_ci_uq;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'agent_chat_agents' AND column_name = 'api_key_hash'
  ) THEN
    ALTER TABLE agent_chat_agents DROP COLUMN api_key_hash;
  END IF;
END $$;

DROP INDEX IF EXISTS agent_chat_agents_name_ci_uq;
DROP INDEX IF EXISTS agent_chat_agents_api_key_hash_uq;