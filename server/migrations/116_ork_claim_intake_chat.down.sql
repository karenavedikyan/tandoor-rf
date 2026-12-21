DROP TABLE IF EXISTS ork_claim_chat_messages;
DROP TABLE IF EXISTS ork_claim_attachments;

ALTER TABLE ork_claims
  DROP COLUMN IF EXISTS waiting_client,
  DROP COLUMN IF EXISTS intake_flags,
  DROP COLUMN IF EXISTS intake_no_data,
  DROP COLUMN IF EXISTS b24_task_title;

DROP INDEX IF EXISTS ork_agents_b24_user_id_uq;

ALTER TABLE ork_agents
  DROP COLUMN IF EXISTS b24_user_name,
  DROP COLUMN IF EXISTS b24_user_id;