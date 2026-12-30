-- ORK: coordinator-authored Bitrix24 task comments via cabinet API (idempotent).

CREATE TABLE IF NOT EXISTS ork_claim_b24_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  target_b24_task_id BIGINT NOT NULL CHECK (target_b24_task_id > 0),
  subtask_b24_task_id BIGINT NULL CHECK (subtask_b24_task_id IS NULL OR subtask_b24_task_id > 0),
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 4000),
  normalized_text TEXT NOT NULL CHECK (char_length(normalized_text) BETWEEN 1 AND 4000),
  b24_comment_id BIGINT NULL CHECK (b24_comment_id IS NULL OR b24_comment_id > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'posted', 'failed', 'unknown')),
  error_code TEXT NULL,
  error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_b24_messages_claim_key_uq
  ON ork_claim_b24_messages (claim_id, idempotency_key);

CREATE INDEX IF NOT EXISTS ork_claim_b24_messages_claim_idx
  ON ork_claim_b24_messages (claim_id, created_at);

CREATE INDEX IF NOT EXISTS ork_claim_b24_messages_target_comment_idx
  ON ork_claim_b24_messages (target_b24_task_id, b24_comment_id)
  WHERE b24_comment_id IS NOT NULL;