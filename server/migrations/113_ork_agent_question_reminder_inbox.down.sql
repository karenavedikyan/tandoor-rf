DELETE FROM ork_approver_reminder_inbox WHERE reminder_type = 'agent_question' OR approval_id IS NULL;

ALTER TABLE ork_approver_reminder_inbox DROP CONSTRAINT IF EXISTS ork_approver_reminder_inbox_approval_id_fkey;
ALTER TABLE ork_approver_reminder_inbox ALTER COLUMN approval_id SET NOT NULL;
ALTER TABLE ork_approver_reminder_inbox ADD CONSTRAINT ork_approver_reminder_inbox_approval_id_fkey
  FOREIGN KEY (approval_id) REFERENCES ork_approvals (id) ON DELETE CASCADE;

ALTER TABLE ork_approver_reminder_inbox DROP CONSTRAINT IF EXISTS ork_approver_reminder_inbox_reminder_type_check;
ALTER TABLE ork_approver_reminder_inbox ADD CONSTRAINT ork_approver_reminder_inbox_reminder_type_check
  CHECK (reminder_type IN ('pre_due', 'overdue'));