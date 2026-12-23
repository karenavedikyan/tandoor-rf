-- Revert claim chat threads: keep only common-group user messages for block-1 chat.

DROP TRIGGER IF EXISTS ork_claim_chat_messages_default_thread_tr ON ork_claim_chat_messages;
DROP FUNCTION IF EXISTS ork_claim_chat_messages_default_thread();

CREATE TABLE IF NOT EXISTS rollback_117_ork_common_manual_members (
  id BIGINT PRIMARY KEY,
  claim_id UUID NOT NULL,
  member_kind TEXT NOT NULL,
  user_id UUID,
  agent_code TEXT,
  added_by_user_id UUID,
  added_at TIMESTAMPTZ NOT NULL,
  removed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS rollback_117_ork_common_system_messages (
  id BIGINT PRIMARY KEY,
  claim_id UUID NOT NULL,
  stage TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author_user_id UUID,
  author_name TEXT NOT NULL,
  author_role_label TEXT NOT NULL,
  agent_code TEXT,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

DO $$
BEGIN
  IF to_regclass('public.ork_claim_chat_threads') IS NOT NULL THEN
    IF to_regclass('public.rollback_117_ork_claim_chat_threads') IS NULL THEN
      CREATE TABLE rollback_117_ork_claim_chat_threads (
        id BIGINT PRIMARY KEY,
        claim_id UUID NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        dm_human_user_id UUID,
        dm_agent_code TEXT,
        created_by_user_id UUID,
        created_at TIMESTAMPTZ NOT NULL,
        deleted_at TIMESTAMPTZ
      );
      CREATE TABLE rollback_117_ork_claim_chat_thread_members (
        id BIGINT PRIMARY KEY,
        thread_id BIGINT NOT NULL,
        member_kind TEXT NOT NULL,
        user_id UUID,
        agent_code TEXT,
        manual_common BOOLEAN NOT NULL,
        added_by_user_id UUID,
        added_at TIMESTAMPTZ NOT NULL,
        removed_at TIMESTAMPTZ
      );
      CREATE TABLE rollback_117_ork_claim_chat_messages (
        id BIGINT PRIMARY KEY,
        claim_id UUID NOT NULL,
        stage TEXT NOT NULL,
        author_kind TEXT NOT NULL,
        author_user_id UUID,
        author_name TEXT NOT NULL,
        author_role_label TEXT NOT NULL,
        agent_code TEXT,
        reply_to_id BIGINT,
        text TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        thread_id BIGINT,
        message_kind TEXT NOT NULL,
        b24_link TEXT
      );
    ELSE
      TRUNCATE rollback_117_ork_claim_chat_messages;
      TRUNCATE rollback_117_ork_claim_chat_thread_members;
      TRUNCATE rollback_117_ork_claim_chat_threads;
      TRUNCATE rollback_117_ork_common_manual_members;
      TRUNCATE rollback_117_ork_common_system_messages;
    END IF;

    INSERT INTO rollback_117_ork_claim_chat_threads (
      id, claim_id, kind, title, dm_human_user_id, dm_agent_code, created_by_user_id, created_at, deleted_at
    )
    SELECT id, claim_id, kind, title, dm_human_user_id, dm_agent_code, created_by_user_id, created_at, deleted_at
      FROM ork_claim_chat_threads
     WHERE kind IN ('dm', 'group');

    INSERT INTO rollback_117_ork_claim_chat_thread_members (
      id, thread_id, member_kind, user_id, agent_code, manual_common, added_by_user_id, added_at, removed_at
    )
    SELECT m.id, m.thread_id, m.member_kind, m.user_id, m.agent_code, m.manual_common, m.added_by_user_id, m.added_at, m.removed_at
      FROM ork_claim_chat_thread_members m
      JOIN ork_claim_chat_threads t ON t.id = m.thread_id
     WHERE t.kind IN ('dm', 'group');

    INSERT INTO rollback_117_ork_claim_chat_messages (
      id, claim_id, stage, author_kind, author_user_id, author_name, author_role_label, agent_code, reply_to_id, text,
      created_at, thread_id, message_kind, b24_link
    )
    SELECT m.id, m.claim_id, m.stage, m.author_kind, m.author_user_id, m.author_name, m.author_role_label, m.agent_code,
           m.reply_to_id, m.text, m.created_at, m.thread_id, m.message_kind, m.b24_link
      FROM ork_claim_chat_messages m
      JOIN ork_claim_chat_threads t ON t.id = m.thread_id
     WHERE t.kind IN ('dm', 'group');

    INSERT INTO rollback_117_ork_common_manual_members (
      id, claim_id, member_kind, user_id, agent_code, added_by_user_id, added_at, removed_at
    )
    SELECT m.id, t.claim_id, m.member_kind, m.user_id, m.agent_code, m.added_by_user_id, m.added_at, m.removed_at
      FROM ork_claim_chat_thread_members m
      JOIN ork_claim_chat_threads t ON t.id = m.thread_id
     WHERE t.kind = 'common' AND m.manual_common = TRUE;

    INSERT INTO rollback_117_ork_common_system_messages (
      id, claim_id, stage, author_kind, author_user_id, author_name, author_role_label, agent_code, text, created_at
    )
    SELECT m.id, t.claim_id, m.stage, m.author_kind, m.author_user_id, m.author_name, m.author_role_label, m.agent_code,
           m.text, m.created_at
      FROM ork_claim_chat_messages m
      JOIN ork_claim_chat_threads t ON t.id = m.thread_id
     WHERE t.kind = 'common' AND m.message_kind = 'system';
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