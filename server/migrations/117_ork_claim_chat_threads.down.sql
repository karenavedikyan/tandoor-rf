-- Revert claim chat threads: keep only common-group user messages for block-1 chat.

DROP TRIGGER IF EXISTS ork_claim_chat_messages_default_thread_tr ON ork_claim_chat_messages;
DROP FUNCTION IF EXISTS ork_claim_chat_messages_default_thread();

DO $$
BEGIN
  IF to_regclass('public.ork_claim_chat_threads') IS NOT NULL THEN
    IF to_regclass('public.rollback_117_ork_claim_chat_threads') IS NULL THEN
      CREATE TABLE rollback_117_ork_claim_chat_threads AS
        SELECT * FROM ork_claim_chat_threads WHERE FALSE;
      CREATE TABLE rollback_117_ork_claim_chat_thread_members AS
        SELECT * FROM ork_claim_chat_thread_members WHERE FALSE;
      CREATE TABLE rollback_117_ork_claim_chat_messages AS
        SELECT * FROM ork_claim_chat_messages WHERE FALSE;
    ELSE
      TRUNCATE rollback_117_ork_claim_chat_messages;
      TRUNCATE rollback_117_ork_claim_chat_thread_members;
      TRUNCATE rollback_117_ork_claim_chat_threads;
    END IF;

    INSERT INTO rollback_117_ork_claim_chat_threads
    SELECT * FROM ork_claim_chat_threads WHERE kind = 'dm';

    INSERT INTO rollback_117_ork_claim_chat_thread_members
    SELECT m.*
      FROM ork_claim_chat_thread_members m
      JOIN ork_claim_chat_threads t ON t.id = m.thread_id
     WHERE t.kind = 'dm';

    INSERT INTO rollback_117_ork_claim_chat_messages
    SELECT m.*
      FROM ork_claim_chat_messages m
      JOIN ork_claim_chat_threads t ON t.id = m.thread_id
     WHERE t.kind = 'dm';
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.ork_claim_chat_message_receipts') IS NOT NULL THEN
    DELETE FROM ork_claim_chat_message_receipts r
     USING ork_claim_chat_messages m
      LEFT JOIN ork_claim_chat_threads t ON t.id = m.thread_id
     WHERE r.message_id = m.id
       AND (t.id IS NULL OR t.kind <> 'common' OR m.message_kind <> 'user');
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.ork_claim_chat_messages') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ork_claim_chat_messages' AND column_name = 'thread_id'
     ) THEN
    UPDATE ork_claim_chat_messages dst
       SET reply_to_id = NULL
      FROM ork_claim_chat_messages src
      LEFT JOIN ork_claim_chat_threads t ON t.id = src.thread_id
     WHERE dst.reply_to_id = src.id
       AND (t.id IS NULL OR t.kind <> 'common' OR src.message_kind <> 'user');

    DELETE FROM ork_claim_chat_messages m
     USING ork_claim_chat_threads t
     WHERE m.thread_id = t.id
       AND (t.kind <> 'common' OR m.message_kind <> 'user');

    DELETE FROM ork_claim_chat_messages
     WHERE thread_id IS NULL;
  END IF;
END $$;

DROP TABLE IF EXISTS ork_claim_chat_thread_reads;
DROP TABLE IF EXISTS ork_claim_chat_message_receipts;

DROP INDEX IF EXISTS ork_claim_chat_messages_thread_idx;

ALTER TABLE ork_claim_chat_messages
  DROP COLUMN IF EXISTS b24_link,
  DROP COLUMN IF EXISTS message_kind,
  DROP COLUMN IF EXISTS thread_id;

DROP TABLE IF EXISTS ork_claim_chat_thread_members;
DROP TABLE IF EXISTS ork_claim_chat_threads;