-- ORK agent questions to staff; KB fields for staff answers.

CREATE TABLE IF NOT EXISTS ork_agent_questions (
  id TEXT PRIMARY KEY CHECK (id ~ '^aq_[A-Za-z0-9]{8,40}$'),
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  agent_code TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('decision', 'client_text')),
  question TEXT NOT NULL CHECK (char_length(question) <= 2000),
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  addressee_user_id UUID NOT NULL REFERENCES users (id),
  addressee_source TEXT NOT NULL CHECK (addressee_source IN ('stage_role', 'agent', 'reassigned')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'cancelled')),
  answer_option_key TEXT,
  answer_text TEXT,
  answered_by_user_id UUID REFERENCES users (id),
  answered_actor_label TEXT,
  answered_channel TEXT CHECK (answered_channel IS NULL OR answered_channel IN ('lk', 'max', 'telegram')),
  answered_at TIMESTAMPTZ,
  remember BOOLEAN NOT NULL DEFAULT TRUE,
  kb_upload_id UUID,
  reminded_at TIMESTAMPTZ,
  escalated_at TIMESTAMPTZ,
  test_mode BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ork_agent_questions_one_open_per_claim_uq
  ON ork_agent_questions (claim_id) WHERE status = 'open';

CREATE INDEX IF NOT EXISTS ork_agent_questions_claim_idx ON ork_agent_questions (claim_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ork_agent_questions_status_idx ON ork_agent_questions (status, updated_at);
CREATE INDEX IF NOT EXISTS ork_agent_questions_addressee_open_idx
  ON ork_agent_questions (addressee_user_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS ork_agent_question_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id TEXT NOT NULL REFERENCES ork_agent_questions (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  content BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_agent_question_files_question_idx ON ork_agent_question_files (question_id);

CREATE TABLE IF NOT EXISTS ork_agent_question_pending_replies (
  channel TEXT NOT NULL CHECK (channel IN ('max', 'telegram')),
  messenger_user_id TEXT NOT NULL,
  question_id TEXT NOT NULL REFERENCES ork_agent_questions (id) ON DELETE CASCADE,
  lk_user_id UUID NOT NULL REFERENCES users (id),
  addressee_user_id UUID NOT NULL REFERENCES users (id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (channel, messenger_user_id)
);

CREATE TABLE IF NOT EXISTS ork_agent_question_messenger_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id TEXT NOT NULL REFERENCES ork_agent_questions (id) ON DELETE CASCADE,
  addressee_user_id UUID NOT NULL REFERENCES users (id),
  notify_user_id UUID NOT NULL REFERENCES users (id),
  channel TEXT NOT NULL CHECK (channel IN ('max', 'telegram')),
  messenger_user_id TEXT NOT NULL,
  message_ref TEXT,
  chat_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  delivery_kind TEXT NOT NULL DEFAULT 'request' CHECK (delivery_kind IN ('request', 'reminder')),
  outbox_idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (question_id, notify_user_id, channel, messenger_user_id, delivery_kind)
);

ALTER TABLE kb_entries
  ADD COLUMN IF NOT EXISTS valid_until DATE,
  ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'librarian'
    CONSTRAINT kb_entries_origin_check CHECK (origin IN ('librarian', 'staff_answer')),
  ADD COLUMN IF NOT EXISTS used_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;

ALTER TABLE kb_uploads
  ADD COLUMN IF NOT EXISTS upload_origin TEXT NOT NULL DEFAULT 'lk'
    CONSTRAINT kb_uploads_upload_origin_check CHECK (upload_origin IN ('lk', 'agent_question')),
  ADD COLUMN IF NOT EXISTS agent_question_id TEXT REFERENCES ork_agent_questions (id) ON DELETE SET NULL;

ALTER TABLE kb_uploads DROP CONSTRAINT IF EXISTS kb_uploads_state_check;
ALTER TABLE kb_uploads ADD CONSTRAINT kb_uploads_state_check
  CHECK (state IN ('queue', 'done', 'ask', 'conf', 'skipped'));

ALTER TABLE kb_questions DROP CONSTRAINT IF EXISTS kb_questions_kind_check;
ALTER TABLE kb_questions ADD CONSTRAINT kb_questions_kind_check
  CHECK (kind IN ('conflict', 'dup', 'private', 'web', 'stale'));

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