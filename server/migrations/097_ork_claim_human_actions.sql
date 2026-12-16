-- ORK claim card human actions (block 2): assignee, expert requests, draft decisions, extended event kinds.

ALTER TABLE ork_claims
  ADD COLUMN IF NOT EXISTS responsible_user_id UUID REFERENCES users (id),
  ADD COLUMN IF NOT EXISTS draft_decisions JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS ork_claim_expert_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  expert_user_id UUID NOT NULL REFERENCES users (id),
  question_text TEXT NOT NULL CHECK (char_length(question_text) BETWEEN 1 AND 4000),
  requested_by_user_id UUID NOT NULL REFERENCES users (id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  answer_event_id BIGINT REFERENCES ork_claim_events (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_expert_requests_one_open_uq
  ON ork_claim_expert_requests (claim_id)
  WHERE closed_at IS NULL;

CREATE INDEX IF NOT EXISTS ork_claim_expert_requests_expert_open_idx
  ON ork_claim_expert_requests (expert_user_id)
  WHERE closed_at IS NULL;

ALTER TABLE ork_claim_events DROP CONSTRAINT IF EXISTS ork_claim_events_kind_check;
ALTER TABLE ork_claim_events ADD CONSTRAINT ork_claim_events_kind_check
  CHECK (kind IN (
    'agent_log', 'comment', 'approval_created', 'approval_decision', 'approval_cancelled', 'claim_upsert',
    'claim_assigned', 'claim_stage_human', 'approval_requested_human', 'expert_requested', 'expert_answered',
    'draft_decided'
  ));

/*
-- Rollback (do not run as a separate migration file):
DROP TABLE IF EXISTS ork_claim_expert_requests;
ALTER TABLE ork_claims DROP COLUMN IF EXISTS draft_decisions;
ALTER TABLE ork_claims DROP COLUMN IF EXISTS responsible_user_id;
ALTER TABLE ork_claim_events DROP CONSTRAINT IF EXISTS ork_claim_events_kind_check;
ALTER TABLE ork_claim_events ADD CONSTRAINT ork_claim_events_kind_check
  CHECK (kind IN ('agent_log', 'comment', 'approval_created', 'approval_decision', 'approval_cancelled', 'claim_upsert'));
*/