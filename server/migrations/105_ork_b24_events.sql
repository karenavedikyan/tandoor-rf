-- ORK: inbound Bitrix24 task/comment events, review queue, deduplication.
-- Additive only.

ALTER TABLE ork_settings
  ADD COLUMN IF NOT EXISTS agent_b24_user_id BIGINT CHECK (agent_b24_user_id IS NULL OR agent_b24_user_id > 0);

CREATE TABLE IF NOT EXISTS ork_b24_inbound_dedup (
  dedup_key TEXT PRIMARY KEY,
  event_kind TEXT NOT NULL,
  b24_task_id BIGINT NOT NULL CHECK (b24_task_id > 0),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_b24_inbound_dedup_task_idx ON ork_b24_inbound_dedup (b24_task_id, received_at DESC);

CREATE TABLE IF NOT EXISTS ork_b24_review_queue (
  id BIGSERIAL PRIMARY KEY,
  b24_task_id BIGINT NOT NULL UNIQUE CHECK (b24_task_id > 0),
  title TEXT NOT NULL DEFAULT '',
  responsible_b24_id BIGINT,
  responsible_name TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 200),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  resolved_by UUID REFERENCES users (id),
  resolution TEXT CHECK (resolution IS NULL OR resolution IN ('claim_created', 'ignored', 'duplicate')),
  resolution_note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS ork_b24_review_queue_open_idx
  ON ork_b24_review_queue (received_at DESC) WHERE resolved_at IS NULL;

ALTER TABLE ork_claim_events DROP CONSTRAINT IF EXISTS ork_claim_events_kind_check;
ALTER TABLE ork_claim_events ADD CONSTRAINT ork_claim_events_kind_check
  CHECK (kind IN (
    'agent_log', 'comment', 'approval_created', 'approval_decision', 'approval_cancelled', 'claim_upsert',
    'claim_assigned', 'claim_stage_human', 'approval_requested_human', 'expert_requested', 'expert_answered',
    'draft_decided', 'claim_manual_created', 'claim_manual_taken', 'claim_manual_released', 'claim_compensation',
    'approval_route_changed',
    'claim_archived', 'claim_unarchived', 'claim_deleted', 'claim_restored',
    'b24_task_added', 'b24_comment', 'b24_read_failed'
  ));