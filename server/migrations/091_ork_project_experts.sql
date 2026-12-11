-- ORK project experts (ВХ / МК / НП): role, categories, optional factory coordinator flag.
-- Idempotent.

ALTER TABLE ork_profiles
  ADD COLUMN IF NOT EXISTS expert_categories TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS factory_coordinator BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE ork_profiles DROP CONSTRAINT IF EXISTS ork_profiles_ork_role_check;
ALTER TABLE ork_profiles ADD CONSTRAINT ork_profiles_ork_role_check
  CHECK (
    ork_role IS NULL OR ork_role IN (
      'ork_head', 'sales_head', 'ork_executor', 'factory_coordinator',
      'client_manager', 'ork_admin', 'project_expert'
    )
  );

ALTER TABLE ork_profiles DROP CONSTRAINT IF EXISTS ork_profiles_expert_fields_check;
ALTER TABLE ork_profiles ADD CONSTRAINT ork_profiles_expert_fields_check
  CHECK (
  (ork_role = 'project_expert'
    AND cardinality(expert_categories) >= 1
    AND expert_categories <@ ARRAY['VH', 'MK', 'NP']::text[])
  OR (ork_role IS DISTINCT FROM 'project_expert'
    AND expert_categories = '{}'
    AND factory_coordinator = FALSE)
  );

CREATE INDEX IF NOT EXISTS ork_profiles_expert_categories_idx
  ON ork_profiles USING GIN (expert_categories)
  WHERE active AND ork_role = 'project_expert';