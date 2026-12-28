ALTER TABLE agent_chat_agents
  DROP COLUMN IF EXISTS signal_last_delivery_error,
  DROP COLUMN IF EXISTS signal_last_delivery_at,
  DROP COLUMN IF EXISTS signal_webhook_token_enc,
  DROP COLUMN IF EXISTS signal_webhook_url;