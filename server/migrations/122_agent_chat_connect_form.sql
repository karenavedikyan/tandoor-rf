-- Подключение агентов через форму: ОРК-права и поля профиля (только additive).
-- Существующие агенты без ork_linked не получают доступ к /api/ork/v1 по ключу чата.

ALTER TABLE agent_chat_agents
  ADD COLUMN IF NOT EXISTS when_to_call TEXT NOT NULL DEFAULT '';

ALTER TABLE agent_chat_agents
  ADD COLUMN IF NOT EXISTS ork_linked BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE agent_chat_agents
  ADD COLUMN IF NOT EXISTS ork_team BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE agent_chat_agents
  ADD COLUMN IF NOT EXISTS perm_read_claims BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE agent_chat_agents
  ADD COLUMN IF NOT EXISTS perm_write_stage_chat BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE agent_chat_agents
  ADD COLUMN IF NOT EXISTS perm_give_conclusion BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE ork_agents
  ADD COLUMN IF NOT EXISTS ui_managed BOOLEAN NOT NULL DEFAULT FALSE;