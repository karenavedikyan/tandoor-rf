-- Restore previous working hours from the audit rows written by migration 119.

ALTER TABLE user_work_settings ALTER COLUMN work_end SET DEFAULT '18:00';

UPDATE user_work_settings ws
   SET work_start = (a.before->>'workStart')::time,
       work_end = (a.before->>'workEnd')::time,
       updated_at = NOW()
  FROM user_work_settings_audit a
 WHERE a.user_id = ws.user_id AND a.after->>'source' = 'migration 119';

DELETE FROM user_work_settings_audit WHERE after->>'source' = 'migration 119';
DELETE FROM schema_migrations WHERE filename = '119_work_hours_9_22.sql';
