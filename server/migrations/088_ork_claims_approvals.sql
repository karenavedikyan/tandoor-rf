-- ORK claims (Рекламации), approvals, MAX bot "ИИ-агент ОРК", agent webhooks, audit.
-- Stage 1 (MVP). Additive only: no existing table is altered or dropped.
-- Rollback: DROP the ork_* tables below (no other table references them).

CREATE TABLE IF NOT EXISTS ork_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  second_approver_threshold_rub NUMERIC(14, 2) NOT NULL DEFAULT 20000
    CHECK (second_approver_threshold_rub >= 0),
  global_test_mode BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES users (id)
);

INSERT INTO ork_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS ork_profiles (
  user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  ork_role TEXT NOT NULL CHECK (
    ork_role IN ('ork_head', 'sales_head', 'ork_executor', 'factory_coordinator', 'client_manager', 'ork_admin')
  ),
  b24_user_id BIGINT CHECK (b24_user_id IS NULL OR b24_user_id > 0),
  max_user_id BIGINT CHECK (max_user_id IS NULL OR max_user_id > 0),
  max_chat_id BIGINT,
  max_linked_at TIMESTAMPTZ,
  quiet_from TIME,
  quiet_to TIME,
  email_copy BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ork_profiles_b24_user_uq
  ON ork_profiles (b24_user_id) WHERE b24_user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ork_profiles_max_user_uq
  ON ork_profiles (max_user_id) WHERE max_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ork_profiles_role_idx ON ork_profiles (ork_role) WHERE active;

CREATE TABLE IF NOT EXISTS ork_max_link_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_max_link_tokens_user_idx ON ork_max_link_tokens (user_id);

CREATE TABLE IF NOT EXISTS ork_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  b24_task_id BIGINT NOT NULL UNIQUE CHECK (b24_task_id > 0),
  claim_no TEXT NOT NULL CHECK (char_length(claim_no) BETWEEN 1 AND 64),
  b24_url TEXT,
  appeal_created_at TIMESTAMPTZ,
  client_name TEXT NOT NULL DEFAULT '',
  client_inn TEXT NOT NULL DEFAULT '',
  client_phone TEXT NOT NULL DEFAULT '',
  client_is_top BOOLEAN NOT NULL DEFAULT FALSE,
  client_is_key BOOLEAN NOT NULL DEFAULT FALSE,
  manager_name TEXT NOT NULL DEFAULT '',
  manager_b24_id BIGINT,
  fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  category TEXT,
  claim_type TEXT,
  stage TEXT,
  sla JSONB NOT NULL DEFAULT '{}'::jsonb,
  amount_estimate NUMERIC(14, 2),
  repeat_of BIGINT[] NOT NULL DEFAULT '{}',
  agent_blocks JSONB NOT NULL DEFAULT '[]'::jsonb,
  drafts JSONB NOT NULL DEFAULT '[]'::jsonb,
  test_mode BOOLEAN NOT NULL DEFAULT TRUE,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_claims_manager_idx ON ork_claims (manager_b24_id);
CREATE INDEX IF NOT EXISTS ork_claims_client_idx ON ork_claims (LOWER(client_name));

CREATE TABLE IF NOT EXISTS ork_approvals (
  id TEXT PRIMARY KEY CHECK (id ~ '^apr_[A-Za-z0-9]{8,40}$'),
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT[] NOT NULL DEFAULT ARRAY['ok', 'no', 'edit'],
  amount NUMERIC(14, 2),
  draft_kind TEXT,
  draft_text TEXT,
  due_at TIMESTAMPTZ,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  requested_roles TEXT[] NOT NULL DEFAULT '{}',
  rules_applied TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'decided', 'cancelled')),
  decision TEXT CHECK (decision IS NULL OR decision IN ('ok', 'no', 'edit')),
  decided_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  test_mode BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ork_approvals_decision_state CHECK (
    (status = 'decided') = (decision IS NOT NULL AND decided_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS ork_approvals_claim_idx ON ork_approvals (claim_id);
CREATE INDEX IF NOT EXISTS ork_approvals_status_idx ON ork_approvals (status, updated_at);

CREATE TABLE IF NOT EXISTS ork_approval_approvers (
  approval_id TEXT NOT NULL REFERENCES ork_approvals (id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users (id),
  ork_role TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('requested', 'threshold', 'top_key', 'repeat', 'stage')),
  decision TEXT CHECK (decision IS NULL OR decision IN ('ok', 'no', 'edit')),
  comment TEXT,
  edited_draft_text TEXT,
  channel TEXT CHECK (channel IS NULL OR channel IN ('max', 'lk')),
  decided_at TIMESTAMPTZ,
  max_chat_id BIGINT,
  max_message_id TEXT,
  max_delivery_status TEXT NOT NULL DEFAULT 'not_sent'
    CHECK (max_delivery_status IN ('not_sent', 'sent', 'failed', 'not_linked', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (approval_id, user_id)
);

CREATE INDEX IF NOT EXISTS ork_approval_approvers_user_idx
  ON ork_approval_approvers (user_id) WHERE decision IS NULL;

-- Awaiting the next MAX text after "Правка"/"Нет".
CREATE TABLE IF NOT EXISTS ork_max_pending_comments (
  max_user_id BIGINT PRIMARY KEY,
  approval_id TEXT NOT NULL REFERENCES ork_approvals (id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users (id),
  decision TEXT NOT NULL CHECK (decision IN ('no', 'edit')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ork_max_processed_updates (
  dedup_key TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ork_claim_events (
  id BIGSERIAL PRIMARY KEY,
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('agent_log', 'comment', 'approval_created', 'approval_decision', 'approval_cancelled', 'claim_upsert')),
  text TEXT NOT NULL DEFAULT '',
  approval_id TEXT,
  actor_user_id UUID REFERENCES users (id),
  actor_label TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_claim_events_claim_idx ON ork_claim_events (claim_id, created_at);

CREATE TABLE IF NOT EXISTS ork_agent_webhook_outbox (
  id BIGSERIAL PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE CHECK (delivery_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  last_http_status INTEGER,
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_agent_webhook_outbox_due_idx
  ON ork_agent_webhook_outbox (next_attempt_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS ork_api_idempotency (
  idempotency_key TEXT NOT NULL,
  route TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (idempotency_key, route)
);

-- Audit: inbound/outbound calls and LK actions; never secrets, tokens or request bodies with PII.
CREATE TABLE IF NOT EXISTS ork_audit_log (
  id BIGSERIAL PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('agent_api', 'agent_webhook', 'max_in', 'max_out', 'lk')),
  action TEXT NOT NULL,
  actor_user_id UUID,
  target TEXT,
  status_code INTEGER,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_audit_log_created_idx ON ork_audit_log (created_at);
