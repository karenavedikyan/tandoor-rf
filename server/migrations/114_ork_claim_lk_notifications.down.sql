DROP INDEX IF EXISTS tt_lk_notifications_user_claim_idx;

ALTER TABLE tt_lk_notifications
  DROP COLUMN IF EXISTS claim_id;