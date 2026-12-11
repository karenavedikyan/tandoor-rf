-- ORK: множественные роли профиля, категории VH/MK/HW/NP/SRV, подрядчики SRV, агент services.

ALTER TABLE ork_profiles
  ADD COLUMN IF NOT EXISTS ork_roles TEXT[] NOT NULL DEFAULT '{}';

UPDATE ork_profiles
   SET ork_roles = ARRAY[ork_role]::text[]
 WHERE ork_role IS NOT NULL
   AND (ork_roles IS NULL OR ork_roles = '{}');

ALTER TABLE ork_profiles DROP CONSTRAINT IF EXISTS ork_profiles_expert_fields_check;
ALTER TABLE ork_profiles ADD CONSTRAINT ork_profiles_expert_fields_check
  CHECK (
    (('project_expert' = ANY (ork_roles) OR ork_role = 'project_expert')
      AND cardinality(expert_categories) >= 1
      AND expert_categories <@ ARRAY['VH', 'MK', 'HW', 'NP', 'SRV']::text[])
    OR (
      NOT ('project_expert' = ANY (ork_roles) OR ork_role = 'project_expert')
      AND expert_categories = '{}'
      AND factory_coordinator = FALSE
    )
  );

DROP INDEX IF EXISTS ork_profiles_expert_categories_idx;
CREATE INDEX IF NOT EXISTS ork_profiles_expert_categories_idx
  ON ork_profiles USING GIN (expert_categories)
  WHERE active AND ('project_expert' = ANY (ork_roles) OR ork_role = 'project_expert');

CREATE INDEX IF NOT EXISTS ork_profiles_ork_roles_idx
  ON ork_profiles USING GIN (ork_roles)
  WHERE active;

CREATE TABLE IF NOT EXISTS ork_srv_contractors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (char_length(trim(name)) >= 1),
  contact TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  onec_id TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ork_srv_contractors_active_idx ON ork_srv_contractors (active, name);

ALTER TABLE ork_claims
  ADD COLUMN IF NOT EXISTS srv_contractor_id UUID REFERENCES ork_srv_contractors (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS srv_contractor_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS srv_act_reference TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS srv_act_status TEXT NOT NULL DEFAULT 'not_received'
    CHECK (srv_act_status IN ('not_received', 'received', 'paid')),
  ADD COLUMN IF NOT EXISTS srv_contractor_responsibility TEXT NOT NULL DEFAULT 'investigating'
    CHECK (srv_contractor_responsibility IN ('yes', 'no', 'investigating')),
  ADD COLUMN IF NOT EXISTS srv_recommendation TEXT NOT NULL DEFAULT ''
    CHECK (srv_recommendation IN ('', 'revisit_contractor', 'withhold_payment', 'close_without_withhold'));

INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
VALUES ('services', 'ork', 'Эксперт по доставке и установке', 'Розница: доставка и установка у клиента', 25, TRUE)
ON CONFLICT (code) DO UPDATE SET
  title = EXCLUDED.title,
  responsibility = EXCLUDED.responsibility,
  active = TRUE,
  updated_at = NOW();

INSERT INTO ork_approval_actions (code, section, stage_code, title, description, sort_order, requires_approval)
VALUES
  ('SRV_P4', 'ork', 'P4', 'Решение (доставка и установка)', 'Согласование по рекламации SRV', 45, TRUE),
  ('SRV_DECISION', 'ork', 'P4', 'Решение SRV (прочие этапы)', '', 46, TRUE)
ON CONFLICT (code) DO NOTHING;

INSERT INTO ork_approval_rules (action_code, approver_kind, approver_role)
SELECT v.code, 'role', 'ork_specialist'
FROM (VALUES ('SRV_P4'), ('SRV_DECISION')) AS v(code)
WHERE NOT EXISTS (SELECT 1 FROM ork_approval_rules r WHERE r.action_code = v.code);