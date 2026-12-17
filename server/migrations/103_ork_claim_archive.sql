-- ORK: архив и мягкое удаление рекламаций.

ALTER TABLE ork_claims
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_by UUID REFERENCES users (id),
  ADD COLUMN IF NOT EXISTS archive_reason TEXT CHECK (archive_reason IS NULL OR char_length(archive_reason) <= 120),
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users (id),
  ADD COLUMN IF NOT EXISTS delete_reason TEXT CHECK (delete_reason IS NULL OR char_length(delete_reason) <= 120);

CREATE INDEX IF NOT EXISTS ork_claims_archived_at_idx
  ON ork_claims (archived_at)
  WHERE archived_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS ork_claims_deleted_at_idx
  ON ork_claims (deleted_at)
  WHERE deleted_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ork_claim_purge_journal (
  id BIGSERIAL PRIMARY KEY,
  claim_no TEXT NOT NULL,
  client_name TEXT NOT NULL DEFAULT '',
  purged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  purged_by_user_id UUID REFERENCES users (id),
  purged_by_label TEXT NOT NULL DEFAULT 'автоматически',
  deleted_at TIMESTAMPTZ,
  deleted_by_user_id UUID REFERENCES users (id),
  delete_reason TEXT
);

CREATE INDEX IF NOT EXISTS ork_claim_purge_journal_purged_idx
  ON ork_claim_purge_journal (purged_at DESC);

ALTER TABLE ork_claim_events DROP CONSTRAINT IF EXISTS ork_claim_events_kind_check;
ALTER TABLE ork_claim_events ADD CONSTRAINT ork_claim_events_kind_check
  CHECK (kind IN (
    'agent_log', 'comment', 'approval_created', 'approval_decision', 'approval_cancelled', 'claim_upsert',
    'claim_assigned', 'claim_stage_human', 'approval_requested_human', 'expert_requested', 'expert_answered',
    'draft_decided', 'claim_manual_created', 'claim_manual_taken', 'claim_manual_released', 'claim_compensation',
    'claim_archived', 'claim_unarchived', 'claim_deleted', 'claim_restored'
  ));