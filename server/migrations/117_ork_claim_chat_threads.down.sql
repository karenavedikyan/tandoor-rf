-- Revert claim chat threads: keep only common-group user messages for block-1 chat.

DROP TRIGGER IF EXISTS ork_claim_chat_messages_default_thread_tr ON ork_claim_chat_messages;
DROP FUNCTION IF EXISTS ork_claim_chat_messages_default_thread();

DELETE FROM ork_claim_chat_message_receipts r
 USING ork_claim_chat_messages m
  LEFT JOIN ork_claim_chat_threads t ON t.id = m.thread_id
 WHERE r.message_id = m.id
   AND (t.id IS NULL OR t.kind <> 'common' OR m.message_kind <> 'user');

DELETE FROM ork_claim_chat_messages m
 USING ork_claim_chat_threads t
 WHERE m.thread_id = t.id
   AND (t.kind <> 'common' OR m.message_kind <> 'user');

DELETE FROM ork_claim_chat_messages
 WHERE thread_id IS NULL;

DROP TABLE IF EXISTS ork_claim_chat_thread_reads;
DROP TABLE IF EXISTS ork_claim_chat_message_receipts;

DROP INDEX IF EXISTS ork_claim_chat_messages_thread_idx;

ALTER TABLE ork_claim_chat_messages
  DROP COLUMN IF EXISTS b24_link,
  DROP COLUMN IF EXISTS message_kind,
  DROP COLUMN IF EXISTS thread_id;

DROP TABLE IF EXISTS ork_claim_chat_thread_members;
DROP TABLE IF EXISTS ork_claim_chat_threads;