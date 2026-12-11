-- ORK stage 1b: admin notification copies, webhook delivery log visibility, second-rule flags for non-P4 actions.
-- Additive / idempotent. Does not erase profile data or overwrite admin-edited approval rules.

ALTER TABLE ork_settings
  ADD COLUMN IF NOT EXISTS admin_notify_copy BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS admin_notify_user_id UUID REFERENCES users (id);

UPDATE ork_settings s
   SET admin_notify_user_id = p.user_id
  FROM ork_profiles p
 WHERE s.id = 1
   AND s.admin_notify_user_id IS NULL
   AND p.active
   AND p.b24_user_id = 12;

CREATE TABLE IF NOT EXISTS ork_admin_copy_inbox (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('approval_created', 'approval_decision', 'agent_notify')),
  approval_id TEXT REFERENCES ork_approvals (id) ON DELETE SET NULL,
  claim_id UUID REFERENCES ork_claims (id) ON DELETE SET NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_admin_copy_inbox_user_idx ON ork_admin_copy_inbox (user_id, created_at DESC);

-- Per-action second-approver flags (P4 only uses second rule in code; others stay disabled in seed).
CREATE TABLE IF NOT EXISTS ork_approval_second_flags (
  action_code TEXT PRIMARY KEY REFERENCES ork_approval_actions (code) ON DELETE CASCADE,
  on_threshold BOOLEAN NOT NULL DEFAULT FALSE,
  on_top_or_key BOOLEAN NOT NULL DEFAULT FALSE,
  on_repeat BOOLEAN NOT NULL DEFAULT FALSE
);

INSERT INTO ork_approval_second_flags (action_code, on_threshold, on_top_or_key, on_repeat) VALUES
  ('P1', FALSE, FALSE, FALSE),
  ('M2', FALSE, FALSE, FALSE),
  ('F1', FALSE, FALSE, FALSE),
  ('F4', FALSE, FALSE, FALSE),
  ('P5', FALSE, FALSE, FALSE),
  ('P7', FALSE, FALSE, FALSE),
  ('P4', TRUE, TRUE, TRUE),
  ('M4', FALSE, FALSE, FALSE),
  ('M5_KEY', FALSE, FALSE, FALSE),
  ('M5_REGULAR', FALSE, FALSE, FALSE),
  ('DECISION', FALSE, FALSE, FALSE)
ON CONFLICT (action_code) DO NOTHING;

-- Drop invalid user-based rules only when never changed by an admin (no audit row).
UPDATE ork_approval_rules r
   SET approver_kind = 'role',
       approver_user_id = NULL,
       approver_role = CASE r.action_code
         WHEN 'M4' THEN 'rop'
         WHEN 'M5_KEY' THEN 'rop'
         ELSE 'ork_specialist'
       END,
       broken = FALSE,
       updated_at = NOW()
 WHERE r.approver_kind = 'user'
   AND r.approver_user_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM ork_approval_rule_audit a WHERE a.target = r.action_code);