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
    'agent_question_reminded', 'agent_question_escalated', 'agent_question_cancelled'
  ));

DROP TABLE IF EXISTS ork_claim_draft_handoff;

ALTER TABLE ork_approval_approvers
  DROP COLUMN IF EXISTS handed_off_at,
  DROP COLUMN IF EXISTS handed_off_by;