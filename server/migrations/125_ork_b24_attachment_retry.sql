-- ORK: retry queue for Bitrix24 comment/chat attachments that were unread at first intake.

CREATE TABLE IF NOT EXISTS ork_b24_comment_attachment_retry (
  id BIGSERIAL PRIMARY KEY,
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  b24_task_id BIGINT NOT NULL CHECK (b24_task_id > 0),
  comment_id BIGINT NOT NULL CHECK (comment_id > 0),
  comment_item_id BIGINT,
  message_id BIGINT,
  via_task_chat BOOLEAN NOT NULL DEFAULT FALSE,
  subtask_b24_task_id BIGINT,
  subtask_title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ork_b24_comment_attachment_retry_uq UNIQUE (b24_task_id, comment_id)
);

CREATE INDEX IF NOT EXISTS ork_b24_comment_attachment_retry_due_idx
  ON ork_b24_comment_attachment_retry (next_attempt_at)
  WHERE status = 'pending';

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
    'b24_subtask_completed', 'b24_subtask_files',
    'b24_attachments_loaded', 'b24_attachments_failed'
  ));

INSERT INTO ork_b24_comment_attachment_retry (
  claim_id,
  b24_task_id,
  comment_id,
  message_id,
  via_task_chat,
  subtask_b24_task_id,
  subtask_title,
  status,
  next_attempt_at
)
SELECT
  e.claim_id,
  CASE
    WHEN COALESCE(e.payload ->> 'subtask_b24_task_id', '') ~ '^[0-9]+$'
    THEN (e.payload ->> 'subtask_b24_task_id')::bigint
    ELSE c.b24_task_id
  END,
  (e.payload ->> 'comment_id')::bigint,
  CASE
    WHEN COALESCE(e.payload ->> 'message_id', '') ~ '^[0-9]+$' THEN (e.payload ->> 'message_id')::bigint
    ELSE NULL
  END,
  COALESCE(e.payload ->> 'source', '') = 'b24_task_chat',
  CASE
    WHEN COALESCE(e.payload ->> 'subtask_b24_task_id', '') ~ '^[0-9]+$' THEN (e.payload ->> 'subtask_b24_task_id')::bigint
    ELSE NULL
  END,
  COALESCE(s.title, ''),
  'pending',
  NOW()
FROM ork_claim_events e
JOIN ork_claims c ON c.id = e.claim_id
LEFT JOIN ork_claim_subtasks s ON s.b24_task_id = (e.payload ->> 'subtask_b24_task_id')::bigint
WHERE e.kind = 'b24_comment'
  AND COALESCE((e.payload ->> 'unresolved_attachment_count')::int, 0) > 0
  AND c.deleted_at IS NULL
  AND c.archived_at IS NULL
  AND COALESCE(e.payload ->> 'comment_id', '') ~ '^[0-9]+$'
ON CONFLICT (b24_task_id, comment_id) DO NOTHING;