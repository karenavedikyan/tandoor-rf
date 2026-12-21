-- ORK block 1: B24 agent staff ids, claim intake, attachments, agent chat

ALTER TABLE ork_agents
  ADD COLUMN IF NOT EXISTS b24_user_id BIGINT CHECK (b24_user_id IS NULL OR (b24_user_id >= 1 AND b24_user_id <= 999999999)),
  ADD COLUMN IF NOT EXISTS b24_user_name TEXT NOT NULL DEFAULT '';

CREATE UNIQUE INDEX IF NOT EXISTS ork_agents_b24_user_id_uq
  ON ork_agents (b24_user_id) WHERE b24_user_id IS NOT NULL;

UPDATE ork_agents a
   SET b24_user_id = s.agent_b24_user_id,
       b24_user_name = COALESCE(NULLIF(BTRIM(a.b24_user_name), ''), 'Координатор')
  FROM ork_settings s
 WHERE s.id = 1
   AND a.code = 'coordinator'
   AND a.section = 'ork'
   AND s.agent_b24_user_id IS NOT NULL
   AND s.agent_b24_user_id >= 1
   AND s.agent_b24_user_id <= 999999999
   AND a.b24_user_id IS NULL;

INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, b24_user_id, b24_user_name)
SELECT
  'coordinator',
  'ork',
  'Координатор',
  'Вести претензию',
  COALESCE((SELECT MAX(sort_order) + 1 FROM ork_agents WHERE section = 'ork'), 1),
  TRUE,
  s.agent_b24_user_id,
  'Координатор'
FROM ork_settings s
WHERE s.id = 1
  AND s.agent_b24_user_id IS NOT NULL
  AND s.agent_b24_user_id >= 1
  AND s.agent_b24_user_id <= 999999999
  AND NOT EXISTS (SELECT 1 FROM ork_agents WHERE code = 'coordinator')
ON CONFLICT (code) DO NOTHING;

ALTER TABLE ork_claims
  ADD COLUMN IF NOT EXISTS b24_task_title TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS intake_no_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS intake_flags JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS waiting_client JSONB NULL;

CREATE TABLE IF NOT EXISTS ork_claim_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('b24_task', 'b24_comment', 'b24_task_chat', 'lk')),
  b24_file_id BIGINT NULL CHECK (b24_file_id IS NULL OR b24_file_id > 0),
  name TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  byte_size INTEGER NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
  kind TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('image', 'video', 'doc', 'other')),
  content BYTEA NULL,
  uploaded_by_user_id UUID NULL REFERENCES users (id),
  uploaded_by_name TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ork_claim_attachments_lk_content_chk CHECK (
    (source = 'lk' AND content IS NOT NULL) OR (source <> 'lk' AND content IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_attachments_claim_b24_file_uq
  ON ork_claim_attachments (claim_id, b24_file_id) WHERE b24_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ork_claim_attachments_claim_idx ON ork_claim_attachments (claim_id, created_at);

CREATE TABLE IF NOT EXISTS ork_claim_chat_messages (
  id BIGSERIAL PRIMARY KEY,
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'agent')),
  author_user_id UUID NULL REFERENCES users (id),
  author_name TEXT NOT NULL,
  author_role_label TEXT NOT NULL DEFAULT '',
  agent_code TEXT NULL,
  reply_to_id BIGINT NULL REFERENCES ork_claim_chat_messages (id),
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_claim_chat_messages_claim_id_idx ON ork_claim_chat_messages (claim_id, id);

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
    'claim_intake_human'
  ));
