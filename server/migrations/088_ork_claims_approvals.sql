-- ORK claims (Рекламации), approvals, messenger delivery via tanbot, agent webhooks, audit.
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

/* --- Stage 1 extensions: rules, agents, object scope (additive) --- */

CREATE TABLE IF NOT EXISTS ork_agents (
  code TEXT PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_]{1,31}$'),
  section TEXT NOT NULL DEFAULT 'ork',
  title TEXT NOT NULL DEFAULT '',
  responsibility TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_agents_section_idx ON ork_agents (section, sort_order);

ALTER TABLE ork_claims
  ADD COLUMN IF NOT EXISTS lk_client_guid UUID,
  ADD COLUMN IF NOT EXISTS current_agent_code TEXT,
  ADD COLUMN IF NOT EXISTS agent_status TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS agent_status_label TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS ork_claims_lk_client_idx ON ork_claims (lk_client_guid) WHERE lk_client_guid IS NOT NULL;

ALTER TABLE ork_approvals
  ADD COLUMN IF NOT EXISTS section TEXT NOT NULL DEFAULT 'ork',
  ADD COLUMN IF NOT EXISTS object_type TEXT NOT NULL DEFAULT 'claim',
  ADD COLUMN IF NOT EXISTS action_code TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS awaiting_second BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE ork_approval_approvers
  ADD COLUMN IF NOT EXISTS approver_slot SMALLINT NOT NULL DEFAULT 1 CHECK (approver_slot IN (1, 2)),
  ADD COLUMN IF NOT EXISTS closed_without_decision BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS closed_note TEXT;

ALTER TABLE ork_approval_approvers
  ALTER COLUMN ork_role DROP NOT NULL;

ALTER TABLE ork_approval_approvers DROP CONSTRAINT IF EXISTS ork_approval_approvers_reason_check;
ALTER TABLE ork_approval_approvers ADD CONSTRAINT ork_approval_approvers_reason_check
  CHECK (reason IN ('requested', 'threshold', 'top_key', 'repeat', 'stage', 'rule', 'second', 'fallback', 'escalation', 'superseded'));

ALTER TABLE ork_profiles ALTER COLUMN ork_role DROP NOT NULL;

ALTER TABLE ork_claim_events
  ADD COLUMN IF NOT EXISTS agent_code TEXT;

ALTER TABLE ork_claim_events DROP CONSTRAINT IF EXISTS ork_claim_events_kind_check;
ALTER TABLE ork_claim_events ADD CONSTRAINT ork_claim_events_kind_check
  CHECK (kind IN ('agent_log', 'comment', 'approval_created', 'approval_decision', 'approval_cancelled', 'claim_upsert'));

CREATE TABLE IF NOT EXISTS ork_approval_actions (
  code TEXT PRIMARY KEY CHECK (char_length(code) BETWEEN 1 AND 32),
  section TEXT NOT NULL DEFAULT 'ork',
  stage_code TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  requires_approval BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_approval_actions_section_idx ON ork_approval_actions (section, sort_order);

CREATE TABLE IF NOT EXISTS ork_approval_rules (
  action_code TEXT NOT NULL REFERENCES ork_approval_actions (code) ON DELETE CASCADE,
  section TEXT NOT NULL DEFAULT 'ork',
  approver_kind TEXT NOT NULL CHECK (approver_kind IN ('none', 'user', 'role')),
  approver_user_id UUID REFERENCES users (id),
  approver_role TEXT,
  broken BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES users (id),
  PRIMARY KEY (action_code),
  CONSTRAINT ork_approval_rules_target CHECK (
    (approver_kind = 'none' AND approver_user_id IS NULL AND approver_role IS NULL)
    OR (approver_kind = 'user' AND approver_user_id IS NOT NULL AND approver_role IS NULL)
    OR (approver_kind = 'role' AND approver_user_id IS NULL AND approver_role IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS ork_approval_second_rule (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  section TEXT NOT NULL DEFAULT 'ork',
  approver_kind TEXT NOT NULL DEFAULT 'role' CHECK (approver_kind IN ('user', 'role')),
  approver_user_id UUID REFERENCES users (id),
  approver_role TEXT DEFAULT 'rop',
  on_threshold BOOLEAN NOT NULL DEFAULT TRUE,
  on_top_or_key BOOLEAN NOT NULL DEFAULT TRUE,
  on_repeat BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES users (id),
  CONSTRAINT ork_approval_second_target CHECK (
    (approver_kind = 'user' AND approver_user_id IS NOT NULL)
    OR (approver_kind = 'role' AND approver_role IS NOT NULL)
  )
);

INSERT INTO ork_approval_second_rule (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS ork_approval_rule_audit (
  id BIGSERIAL PRIMARY KEY,
  actor_user_id UUID NOT NULL REFERENCES users (id),
  target TEXT NOT NULL,
  before JSONB NOT NULL DEFAULT '{}'::jsonb,
  after JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_approval_rule_audit_created_idx ON ork_approval_rule_audit (created_at DESC);

INSERT INTO ork_approval_actions (code, stage_code, title, description, sort_order, requires_approval) VALUES
  ('P1', 'P1', 'Приём', 'Вопросы клиенту, чего не хватает', 10, TRUE),
  ('M2', 'M2', 'Запрос внутри', 'Запрос складу, логистике, ОТК', 20, TRUE),
  ('F1', 'F1', 'Запрос на фабрику', 'Текст запроса, партия, фото', 30, TRUE),
  ('P4', 'P4', 'Решение', 'Отказ, частично, полностью, сумма', 40, TRUE),
  ('M4', 'M4', 'Вина компании', 'Удовлетворить и списать', 50, TRUE),
  ('M5_KEY', 'M5', 'Вина клиента (ключевой/ТОП)', 'Лояльное решение', 60, TRUE),
  ('M5_REGULAR', 'M5', 'Вина клиента (обычный)', 'Отказ', 70, TRUE),
  ('P5', 'P5', 'Исполнение', 'Ответ клиенту и задача менеджеру', 80, TRUE),
  ('P7', 'P7', 'Закрытие', 'Итог, причина, решение', 90, TRUE),
  ('F4', 'F4', 'Рекламация фабрике', 'Возмещение, замена, зачёт брака', 100, TRUE),
  ('DECISION', NULL, 'Решение (нестандарт)', 'Нестандартный запрос согласования', 500, TRUE)
ON CONFLICT (code) DO NOTHING;

INSERT INTO ork_approval_rules (action_code, approver_kind, approver_role) VALUES
  ('P1', 'role', 'ork_specialist'),
  ('M2', 'role', 'ork_specialist'),
  ('F1', 'role', 'ork_specialist'),
  ('P4', 'role', 'ork_specialist'),
  ('M4', 'role', 'rop'),
  ('M5_KEY', 'role', 'rop'),
  ('M5_REGULAR', 'role', 'ork_specialist'),
  ('P5', 'role', 'ork_specialist'),
  ('P7', 'role', 'ork_specialist'),
  ('F4', 'role', 'ork_specialist'),
  ('DECISION', 'role', 'ork_specialist')
ON CONFLICT (action_code) DO NOTHING;

/* --- Profile work settings and ORK approvals via shared tanbot --- */

CREATE TABLE IF NOT EXISTS user_work_settings (
  user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  work_start TIME NOT NULL DEFAULT '09:00',
  work_end TIME NOT NULL DEFAULT '18:00',
  deputy_user_id UUID REFERENCES users (id),
  absent BOOLEAN NOT NULL DEFAULT FALSE,
  urgent_outside_hours BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT user_work_settings_hours CHECK (work_start < work_end)
);

CREATE TABLE IF NOT EXISTS user_work_settings_audit (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  actor_user_id UUID NOT NULL REFERENCES users (id),
  before JSONB NOT NULL DEFAULT '{}'::jsonb,
  after JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_work_settings_audit_user_idx ON user_work_settings_audit (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ork_approval_pending_replies (
  channel TEXT NOT NULL CHECK (channel IN ('max', 'telegram')),
  messenger_user_id TEXT NOT NULL,
  approval_id TEXT NOT NULL REFERENCES ork_approvals (id) ON DELETE CASCADE,
  lk_user_id UUID NOT NULL REFERENCES users (id),
  approver_user_id UUID NOT NULL REFERENCES users (id),
  decision TEXT NOT NULL CHECK (decision IN ('no', 'edit')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (channel, messenger_user_id)
);

CREATE TABLE IF NOT EXISTS ork_approval_messenger_dedup (
  dedup_key TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ork_approval_messenger_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id TEXT NOT NULL REFERENCES ork_approvals (id) ON DELETE CASCADE,
  approver_user_id UUID NOT NULL REFERENCES users (id),
  notify_user_id UUID NOT NULL REFERENCES users (id),
  channel TEXT NOT NULL CHECK (channel IN ('max', 'telegram')),
  messenger_user_id TEXT NOT NULL,
  message_ref TEXT,
  chat_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  outbox_idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (approval_id, approver_user_id, channel, messenger_user_id)
);

CREATE INDEX IF NOT EXISTS ork_approval_messenger_deliveries_approval_idx
  ON ork_approval_messenger_deliveries (approval_id);

ALTER TABLE ork_approval_approvers DROP CONSTRAINT IF EXISTS ork_approval_approvers_channel_check;
ALTER TABLE ork_approval_approvers ADD CONSTRAINT ork_approval_approvers_channel_check
  CHECK (channel IS NULL OR channel IN ('max', 'telegram', 'lk'));

ALTER TABLE ork_audit_log DROP CONSTRAINT IF EXISTS ork_audit_log_channel_check;
ALTER TABLE ork_audit_log ADD CONSTRAINT ork_audit_log_channel_check
  CHECK (channel IN ('agent_api', 'agent_webhook', 'max_in', 'max_out', 'telegram_in', 'telegram_out', 'lk'));
