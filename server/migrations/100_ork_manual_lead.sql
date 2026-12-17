-- ORK: ручное создание рекламаций и ручное ведение (manual_by).

ALTER TABLE ork_claims
  ADD COLUMN IF NOT EXISTS manual_by UUID REFERENCES users (id),
  ADD COLUMN IF NOT EXISTS manual_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS lk_source TEXT NOT NULL DEFAULT 'b24';

ALTER TABLE ork_claims DROP CONSTRAINT IF EXISTS ork_claims_lk_source_check;
ALTER TABLE ork_claims ADD CONSTRAINT ork_claims_lk_source_check
  CHECK (lk_source IN ('b24', 'lk'));

CREATE INDEX IF NOT EXISTS ork_claims_manual_by_idx
  ON ork_claims (manual_by)
  WHERE manual_by IS NOT NULL AND closed_at IS NULL;

CREATE SEQUENCE IF NOT EXISTS ork_lk_manual_b24_task_id_seq AS BIGINT START WITH 900000001 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS ork_lk_claim_no_seq AS BIGINT START WITH 1001 INCREMENT BY 1;

ALTER TABLE ork_claim_events DROP CONSTRAINT IF EXISTS ork_claim_events_kind_check;
ALTER TABLE ork_claim_events ADD CONSTRAINT ork_claim_events_kind_check
  CHECK (kind IN (
    'agent_log', 'comment', 'approval_created', 'approval_decision', 'approval_cancelled', 'claim_upsert',
    'claim_assigned', 'claim_stage_human', 'approval_requested_human', 'expert_requested', 'expert_answered',
    'draft_decided', 'claim_manual_created', 'claim_manual_taken', 'claim_manual_released', 'claim_compensation'
  ));