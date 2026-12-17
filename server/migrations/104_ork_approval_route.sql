-- ORK: согласующие по направлению и путь согласования в рекламации.

CREATE TABLE IF NOT EXISTS ork_approval_category_rules (
  action_code TEXT NOT NULL REFERENCES ork_approval_actions (code) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('VH', 'MK', 'NP', 'HW', 'SRV')),
  approver_kind TEXT NOT NULL CHECK (approver_kind IN ('none', 'user', 'role')),
  approver_user_id UUID REFERENCES users (id),
  approver_role TEXT,
  broken BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES users (id),
  PRIMARY KEY (action_code, category),
  CONSTRAINT ork_approval_category_rules_target CHECK (
    (approver_kind = 'none' AND approver_user_id IS NULL AND approver_role IS NULL)
    OR (approver_kind = 'user' AND approver_user_id IS NOT NULL AND approver_role IS NULL)
    OR (approver_kind = 'role' AND approver_user_id IS NULL AND approver_role IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS ork_claim_approval_route (
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  action_code TEXT NOT NULL,
  slot SMALLINT NOT NULL CHECK (slot IN (1, 2)),
  approver_kind TEXT NOT NULL CHECK (approver_kind IN ('none', 'user', 'role')),
  approver_user_id UUID REFERENCES users (id),
  approver_role TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES users (id),
  PRIMARY KEY (claim_id, action_code, slot),
  CONSTRAINT ork_claim_approval_route_target CHECK (
    (approver_kind = 'none' AND approver_user_id IS NULL AND approver_role IS NULL)
    OR (approver_kind = 'user' AND approver_user_id IS NOT NULL AND approver_role IS NULL)
    OR (approver_kind = 'role' AND approver_user_id IS NULL AND approver_role IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS ork_claim_approval_route_claim_idx ON ork_claim_approval_route (claim_id);

ALTER TABLE ork_approval_rule_audit
  ADD COLUMN IF NOT EXISTS category TEXT CHECK (category IS NULL OR category IN ('VH', 'MK', 'NP', 'HW', 'SRV'));

ALTER TABLE ork_approval_approvers DROP CONSTRAINT IF EXISTS ork_approval_approvers_reason_check;
ALTER TABLE ork_approval_approvers ADD CONSTRAINT ork_approval_approvers_reason_check
  CHECK (reason IN (
    'requested', 'threshold', 'top_key', 'repeat', 'stage', 'rule', 'second', 'fallback', 'escalation', 'superseded',
    'category', 'claim'
  ));

ALTER TABLE ork_claim_events DROP CONSTRAINT IF EXISTS ork_claim_events_kind_check;
ALTER TABLE ork_claim_events ADD CONSTRAINT ork_claim_events_kind_check
  CHECK (kind IN (
    'agent_log', 'comment', 'approval_created', 'approval_decision', 'approval_cancelled', 'claim_upsert',
    'claim_assigned', 'claim_stage_human', 'approval_requested_human', 'expert_requested', 'expert_answered',
    'draft_decided', 'claim_manual_created', 'claim_manual_taken', 'claim_manual_released', 'claim_compensation',
    'approval_route_changed',
    'claim_archived', 'claim_unarchived', 'claim_deleted', 'claim_restored'
  ));