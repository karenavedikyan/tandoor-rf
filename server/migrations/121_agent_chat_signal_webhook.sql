-- Per-agent outbound signal (webhook) for custom agents in agent chat.
-- Additive only.

ALTER TABLE agent_chat_agents
  ADD COLUMN IF NOT EXISTS signal_webhook_url TEXT,
  ADD COLUMN IF NOT EXISTS signal_webhook_token_enc TEXT,
  ADD COLUMN IF NOT EXISTS signal_last_delivery_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS signal_last_delivery_error TEXT;