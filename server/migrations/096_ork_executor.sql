-- ORK executor switch: agents (webhook) vs cowork (MCP). Default agents — prod behaviour unchanged until admin toggles.

ALTER TABLE ork_settings
  ADD COLUMN IF NOT EXISTS executor TEXT NOT NULL DEFAULT 'agents',
  ADD COLUMN IF NOT EXISTS executor_changed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS executor_changed_by UUID REFERENCES users (id);

ALTER TABLE ork_settings DROP CONSTRAINT IF EXISTS ork_settings_executor_check;
ALTER TABLE ork_settings ADD CONSTRAINT ork_settings_executor_check
  CHECK (executor IN ('agents', 'cowork'));

ALTER TABLE mcp_tokens
  ADD COLUMN IF NOT EXISTS ork_executor BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE ork_agent_webhook_outbox
  ADD COLUMN IF NOT EXISTS consumed_by TEXT NULL;

ALTER TABLE ork_agent_webhook_outbox DROP CONSTRAINT IF EXISTS ork_agent_webhook_outbox_consumed_by_check;
ALTER TABLE ork_agent_webhook_outbox ADD CONSTRAINT ork_agent_webhook_outbox_consumed_by_check
  CHECK (consumed_by IS NULL OR consumed_by IN ('agents', 'cowork'));