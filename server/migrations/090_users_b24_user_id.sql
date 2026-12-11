-- Canonical Bitrix24 user id on LK users (staff). Idempotent; does not overwrite existing values.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS b24_user_id BIGINT
  CHECK (b24_user_id IS NULL OR b24_user_id > 0);

CREATE UNIQUE INDEX IF NOT EXISTS users_b24_user_id_uq
  ON users (b24_user_id)
  WHERE b24_user_id IS NOT NULL;

DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT p.user_id, p.b24_user_id
    FROM ork_profiles p
    INNER JOIN users u ON u.id = p.user_id
    WHERE p.b24_user_id IS NOT NULL
      AND u.b24_user_id IS NULL
    ORDER BY p.b24_user_id, u.id
  LOOP
    IF EXISTS (
      SELECT 1 FROM users x WHERE x.b24_user_id = rec.b24_user_id AND x.id <> rec.user_id
    ) THEN
      RAISE NOTICE '090_users_b24_user_id: skip user % — b24_user_id % already assigned', rec.user_id, rec.b24_user_id;
    ELSE
      UPDATE users
      SET b24_user_id = rec.b24_user_id, updated_at = NOW()
      WHERE id = rec.user_id AND b24_user_id IS NULL;
    END IF;
  END LOOP;
END $$;