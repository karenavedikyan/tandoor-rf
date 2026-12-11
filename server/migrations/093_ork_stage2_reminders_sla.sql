-- ORK stage 2: approval reminders (due / overdue), approval.overdue webhook marker, claim SLA settings.
-- Additive and idempotent.

ALTER TABLE ork_settings
  ADD COLUMN IF NOT EXISTS sla_client_reply_hours INT NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS sla_materials_days INT NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS sla_decision_days INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS sla_factory_days INT NOT NULL DEFAULT 2;

ALTER TABLE ork_settings DROP CONSTRAINT IF EXISTS ork_settings_sla_client_reply_hours_check;
ALTER TABLE ork_settings ADD CONSTRAINT ork_settings_sla_client_reply_hours_check
  CHECK (sla_client_reply_hours >= 1 AND sla_client_reply_hours <= 168);

ALTER TABLE ork_settings DROP CONSTRAINT IF EXISTS ork_settings_sla_materials_days_check;
ALTER TABLE ork_settings ADD CONSTRAINT ork_settings_sla_materials_days_check
  CHECK (sla_materials_days >= 1 AND sla_materials_days <= 90);

ALTER TABLE ork_settings DROP CONSTRAINT IF EXISTS ork_settings_sla_decision_days_check;
ALTER TABLE ork_settings ADD CONSTRAINT ork_settings_sla_decision_days_check
  CHECK (sla_decision_days >= 1 AND sla_decision_days <= 90);

ALTER TABLE ork_settings DROP CONSTRAINT IF EXISTS ork_settings_sla_factory_days_check;
ALTER TABLE ork_settings ADD CONSTRAINT ork_settings_sla_factory_days_check
  CHECK (sla_factory_days >= 1 AND sla_factory_days <= 90);

ALTER TABLE ork_approvals
  ADD COLUMN IF NOT EXISTS overdue_webhook_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pre_due_reminded_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS ork_approval_approver_reminders (
  approval_id TEXT NOT NULL REFERENCES ork_approvals (id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  reminder_type TEXT NOT NULL CHECK (reminder_type IN ('pre_due', 'overdue')),
  last_reminded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (approval_id, user_id, reminder_type)
);

CREATE INDEX IF NOT EXISTS ork_approval_approver_reminders_due_idx
  ON ork_approval_approver_reminders (reminder_type, last_reminded_at);

CREATE TABLE IF NOT EXISTS ork_approver_reminder_inbox (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  approval_id TEXT NOT NULL REFERENCES ork_approvals (id) ON DELETE CASCADE,
  claim_id UUID REFERENCES ork_claims (id) ON DELETE SET NULL,
  reminder_type TEXT NOT NULL CHECK (reminder_type IN ('pre_due', 'overdue')),
  summary TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_approver_reminder_inbox_user_idx
  ON ork_approver_reminder_inbox (user_id, created_at DESC);

ALTER TABLE ork_admin_copy_inbox DROP CONSTRAINT IF EXISTS ork_admin_copy_inbox_kind_check;
ALTER TABLE ork_admin_copy_inbox ADD CONSTRAINT ork_admin_copy_inbox_kind_check
  CHECK (kind IN ('approval_created', 'approval_decision', 'agent_notify', 'approval_overdue'));