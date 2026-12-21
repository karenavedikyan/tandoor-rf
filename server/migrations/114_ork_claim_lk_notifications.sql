ALTER TABLE tt_lk_notifications
  ADD COLUMN IF NOT EXISTS claim_id UUID REFERENCES ork_claims (id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS tt_lk_notifications_user_claim_idx
  ON tt_lk_notifications (user_id, claim_id)
  WHERE claim_id IS NOT NULL;