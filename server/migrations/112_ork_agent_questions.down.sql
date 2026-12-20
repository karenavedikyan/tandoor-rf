ALTER TABLE kb_uploads DROP CONSTRAINT IF EXISTS kb_uploads_state_check;
ALTER TABLE kb_uploads ADD CONSTRAINT kb_uploads_state_check
  CHECK (state IN ('queue', 'done', 'ask', 'conf'));

ALTER TABLE kb_uploads DROP COLUMN IF EXISTS agent_question_id;
ALTER TABLE kb_uploads DROP COLUMN IF EXISTS upload_origin;

ALTER TABLE kb_entries DROP COLUMN IF EXISTS last_used_at;
ALTER TABLE kb_entries DROP COLUMN IF EXISTS used_count;
ALTER TABLE kb_entries DROP COLUMN IF EXISTS origin;
ALTER TABLE kb_entries DROP COLUMN IF EXISTS valid_until;

DROP TABLE IF EXISTS ork_agent_question_messenger_deliveries;
DROP TABLE IF EXISTS ork_agent_question_pending_replies;
DROP TABLE IF EXISTS ork_agent_question_files;
DROP TABLE IF EXISTS ork_agent_questions;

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

ALTER TABLE kb_questions DROP CONSTRAINT IF EXISTS kb_questions_kind_check;
ALTER TABLE kb_questions ADD CONSTRAINT kb_questions_kind_check
  CHECK (kind IN ('conflict', 'dup', 'private', 'web'));