ALTER TABLE ork_agent_webhook_outbox DROP CONSTRAINT IF EXISTS ork_agent_webhook_outbox_consumed_by_check;
ALTER TABLE ork_agent_webhook_outbox DROP COLUMN IF EXISTS consumed_by;

ALTER TABLE mcp_tokens DROP COLUMN IF EXISTS ork_executor;

ALTER TABLE ork_settings DROP CONSTRAINT IF EXISTS ork_settings_executor_check;
ALTER TABLE ork_settings DROP COLUMN IF EXISTS executor_changed_by;
ALTER TABLE ork_settings DROP COLUMN IF EXISTS executor_changed_at;
ALTER TABLE ork_settings DROP COLUMN IF EXISTS executor;