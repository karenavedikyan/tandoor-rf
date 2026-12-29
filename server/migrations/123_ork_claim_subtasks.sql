-- ORK: Bitrix24 subtasks under claim tasks (coordinator API, idempotent).

CREATE TABLE IF NOT EXISTS ork_claim_subtasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  b24_task_id BIGINT NULL CHECK (b24_task_id IS NULL OR b24_task_id > 0),
  assignee_b24_user_id BIGINT NOT NULL CHECK (assignee_b24_user_id > 0),
  assignee_agent_code TEXT NULL,
  assignee_user_id UUID NULL REFERENCES users (id),
  assignee_label TEXT NOT NULL DEFAULT '' CHECK (char_length(assignee_label) <= 255),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 500),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 20000),
  deadline_at TIMESTAMPTZ NULL,
  attachment_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL CHECK (status IN ('pending', 'created', 'failed', 'unknown')),
  error_code TEXT NULL,
  error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_subtasks_claim_key_uq
  ON ork_claim_subtasks (claim_id, idempotency_key);

CREATE INDEX IF NOT EXISTS ork_claim_subtasks_claim_idx
  ON ork_claim_subtasks (claim_id, created_at);

CREATE INDEX IF NOT EXISTS ork_claim_subtasks_b24_task_idx
  ON ork_claim_subtasks (b24_task_id) WHERE b24_task_id IS NOT NULL;

ALTER TABLE ork_claim_events DROP CONSTRAINT IF EXISTS ork_claim_events_kind_check;
ALTER TABLE ork_claim_events ADD CONSTRAINT ork_claim_events_kind_check
  CHECK (kind IN (
    'agent_log', 'comment', 'approval_created', 'approval_decision', 'approval_cancelled', 'claim_upsert',
    'claim_assigned', 'claim_stage_human', 'approval_requested_human', 'expert_requested', 'expert_answered',
    'draft_decided', 'claim_manual_created', 'claim_manual_taken', 'claim_manual_released', 'claim_compensation',
    'approval_route_changed',
    'claim_archived', 'claim_unarchived', 'claim_deleted', 'claim_restored',
    'b24_task_added', 'b24_comment', 'b24_read_failed',
    'agent_question_created', 'agent_question_answered', 'agent_question_reassigned',
    'agent_question_reminded', 'agent_question_escalated', 'agent_question_cancelled',
    'approval_handed_off', 'approval_handoff_returned', 'approval_reminded_manual',
    'draft_handed_off', 'draft_handoff_returned',
    'claim_intake_human',
    'b24_subtask_created', 'b24_subtask_failed'
  ));