-- Owner decision: working hours 09:00-22:00 for everyone. Users can change them later in the profile.

ALTER TABLE user_work_settings ALTER COLUMN work_end SET DEFAULT '22:00';

-- Previous values are kept in the audit table so they can be restored.
INSERT INTO user_work_settings_audit (user_id, actor_user_id, before, after)
SELECT user_id, user_id,
       jsonb_build_object('workStart', to_char(work_start, 'HH24:MI'), 'workEnd', to_char(work_end, 'HH24:MI')),
       jsonb_build_object('workStart', '09:00', 'workEnd', '22:00', 'source', 'migration 119')
  FROM user_work_settings
 WHERE work_start <> '09:00' OR work_end <> '22:00';

UPDATE user_work_settings
   SET work_start = '09:00', work_end = '22:00', updated_at = NOW()
 WHERE work_start <> '09:00' OR work_end <> '22:00';
