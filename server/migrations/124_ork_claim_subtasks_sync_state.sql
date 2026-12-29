-- ORK: Bitrix24 subtask completion and file sync state (part 2).

ALTER TABLE ork_claim_subtasks
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS last_b24_status SMALLINT NULL,
  ADD COLUMN IF NOT EXISTS synced_b24_file_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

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
    'b24_subtask_created', 'b24_subtask_failed',
    'b24_subtask_completed', 'b24_subtask_files'
  ));