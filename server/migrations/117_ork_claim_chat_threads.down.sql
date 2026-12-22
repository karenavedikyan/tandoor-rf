DROP TABLE IF EXISTS ork_claim_chat_thread_reads;
DROP TABLE IF EXISTS ork_claim_chat_message_receipts;

DROP INDEX IF EXISTS ork_claim_chat_messages_thread_idx;

ALTER TABLE ork_claim_chat_messages
  DROP COLUMN IF EXISTS b24_link,
  DROP COLUMN IF EXISTS message_kind,
  DROP COLUMN IF EXISTS thread_id;

DROP TABLE IF EXISTS ork_claim_chat_thread_members;
DROP TABLE IF EXISTS ork_claim_chat_threads;