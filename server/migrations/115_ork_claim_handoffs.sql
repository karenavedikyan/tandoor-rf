-- Передача черновика и метаданные передачи согласования в рамках одной рекламации.

ALTER TABLE ork_approval_approvers
  ADD COLUMN IF NOT EXISTS handed_off_by UUID REFERENCES users (id),
  ADD COLUMN IF NOT EXISTS handed_off_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS ork_claim_draft_handoff (
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  draft_kind TEXT NOT NULL CHECK (char_length(draft_kind) BETWEEN 1 AND 64),
  assignee_user_id UUID NOT NULL REFERENCES users (id),
  handed_off_by UUID NOT NULL REFERENCES users (id),
  handed_off_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (claim_id, draft_kind)
);

CREATE INDEX IF NOT EXISTS ork_claim_draft_handoff_assignee_idx
  ON ork_claim_draft_handoff (assignee_user_id);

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
    'draft_handed_off', 'draft_handoff_returned'
  ));