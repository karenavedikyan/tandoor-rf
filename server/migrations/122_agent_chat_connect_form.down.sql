ALTER TABLE ork_agents DROP COLUMN IF EXISTS ui_managed;

ALTER TABLE agent_chat_agents DROP COLUMN IF EXISTS perm_give_conclusion;
ALTER TABLE agent_chat_agents DROP COLUMN IF EXISTS perm_write_stage_chat;
ALTER TABLE agent_chat_agents DROP COLUMN IF EXISTS perm_read_claims;
ALTER TABLE agent_chat_agents DROP COLUMN IF EXISTS ork_team;
ALTER TABLE agent_chat_agents DROP COLUMN IF EXISTS ork_linked;
ALTER TABLE agent_chat_agents DROP COLUMN IF EXISTS when_to_call;