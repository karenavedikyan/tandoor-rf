-- Сохраняем текст в журнале; для отката CHECK переводим в обычный комментарий.
UPDATE ork_claim_events SET kind = 'comment' WHERE kind = 'claim_intake_human';

DELETE FROM ork_agents a
 WHERE a.code = 'coordinator'
   AND a.section = 'ork'
   AND a.responsibility = 'Вести претензию'
   AND NOT EXISTS (SELECT 1 FROM ork_claims c WHERE c.current_agent_code = 'coordinator');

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

DROP TABLE IF EXISTS ork_claim_chat_messages;
DROP TABLE IF EXISTS ork_claim_attachments;

ALTER TABLE ork_claims
  DROP COLUMN IF EXISTS waiting_client,
  DROP COLUMN IF EXISTS intake_flags,
  DROP COLUMN IF EXISTS intake_no_data,
  DROP COLUMN IF EXISTS b24_task_title;

DROP INDEX IF EXISTS ork_agents_b24_user_id_uq;

ALTER TABLE ork_agents
  DROP COLUMN IF EXISTS b24_user_name,
  DROP COLUMN IF EXISTS b24_user_id;
