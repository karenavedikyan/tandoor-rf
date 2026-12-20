-- LK inbox rows for agent-question reminders (approval_id optional).

ALTER TABLE ork_approver_reminder_inbox DROP CONSTRAINT IF EXISTS ork_approver_reminder_inbox_reminder_type_check;
ALTER TABLE ork_approver_reminder_inbox ADD CONSTRAINT ork_approver_reminder_inbox_reminder_type_check
  CHECK (reminder_type IN ('pre_due', 'overdue', 'agent_question'));

ALTER TABLE ork_approver_reminder_inbox DROP CONSTRAINT IF EXISTS ork_approver_reminder_inbox_approval_id_fkey;
ALTER TABLE ork_approver_reminder_inbox ALTER COLUMN approval_id DROP NOT NULL;
ALTER TABLE ork_approver_reminder_inbox ADD CONSTRAINT ork_approver_reminder_inbox_approval_id_fkey
  FOREIGN KEY (approval_id) REFERENCES ork_approvals (id) ON DELETE CASCADE;