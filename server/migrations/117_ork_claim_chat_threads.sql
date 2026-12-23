-- ORK claim chats block 2: threads, members, receipts, message extensions

CREATE TABLE IF NOT EXISTS ork_claim_chat_threads (
  id BIGSERIAL PRIMARY KEY,
  claim_id UUID NOT NULL REFERENCES ork_claims (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('common', 'dm', 'group')),
  title TEXT NOT NULL DEFAULT '' CHECK (char_length(title) <= 40),
  dm_human_user_id UUID NULL REFERENCES users (id),
  dm_agent_code TEXT NULL,
  created_by_user_id UUID NULL REFERENCES users (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ NULL,
  CONSTRAINT ork_claim_chat_threads_dm_chk CHECK (
    (kind = 'dm' AND dm_human_user_id IS NOT NULL AND dm_agent_code IS NOT NULL AND char_length(dm_agent_code) >= 1)
    OR (kind <> 'dm' AND dm_human_user_id IS NULL AND dm_agent_code IS NULL)
  ),
  CONSTRAINT ork_claim_chat_threads_common_no_del_chk CHECK (
    kind <> 'common' OR deleted_at IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_chat_threads_common_uq
  ON ork_claim_chat_threads (claim_id) WHERE kind = 'common';

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_chat_threads_dm_uq
  ON ork_claim_chat_threads (claim_id, dm_human_user_id, dm_agent_code)
  WHERE kind = 'dm' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS ork_claim_chat_threads_claim_idx
  ON ork_claim_chat_threads (claim_id, kind, deleted_at);

CREATE TABLE IF NOT EXISTS ork_claim_chat_thread_members (
  id BIGSERIAL PRIMARY KEY,
  thread_id BIGINT NOT NULL REFERENCES ork_claim_chat_threads (id) ON DELETE CASCADE,
  member_kind TEXT NOT NULL CHECK (member_kind IN ('human', 'agent')),
  user_id UUID NULL REFERENCES users (id),
  agent_code TEXT NULL,
  manual_common BOOLEAN NOT NULL DEFAULT FALSE,
  added_by_user_id UUID NULL REFERENCES users (id),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  removed_at TIMESTAMPTZ NULL,
  CONSTRAINT ork_claim_chat_thread_members_who_chk CHECK (
    (member_kind = 'human' AND user_id IS NOT NULL AND agent_code IS NULL)
    OR (member_kind = 'agent' AND agent_code IS NOT NULL AND char_length(agent_code) >= 1 AND user_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_chat_thread_members_human_uq
  ON ork_claim_chat_thread_members (thread_id, user_id)
  WHERE member_kind = 'human' AND removed_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_chat_thread_members_agent_uq
  ON ork_claim_chat_thread_members (thread_id, agent_code)
  WHERE member_kind = 'agent' AND removed_at IS NULL;

CREATE INDEX IF NOT EXISTS ork_claim_chat_thread_members_thread_idx
  ON ork_claim_chat_thread_members (thread_id) WHERE removed_at IS NULL;

ALTER TABLE ork_claim_chat_messages
  ADD COLUMN IF NOT EXISTS thread_id BIGINT NULL REFERENCES ork_claim_chat_threads (id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS message_kind TEXT NOT NULL DEFAULT 'user'
    CHECK (message_kind IN ('user', 'system')),
  ADD COLUMN IF NOT EXISTS b24_link TEXT NULL;

-- Restore personal threads from rollback_117 archive before common-thread backfill (idempotent if no archive).
DO $$
DECLARE
  expected_threads BIGINT;
  restored_threads BIGINT;
  expected_messages BIGINT;
  restored_messages BIGINT;
BEGIN
  IF to_regclass('public.rollback_117_ork_claim_chat_threads') IS NULL THEN
    RETURN;
  END IF;
  EXECUTE 'SELECT COUNT(*) FROM rollback_117_ork_claim_chat_threads r JOIN ork_claims c ON c.id = r.claim_id'
    INTO expected_threads;
  IF expected_threads < 1 THEN
    RETURN;
  END IF;

  INSERT INTO ork_claim_chat_threads (
    id, claim_id, kind, title, dm_human_user_id, dm_agent_code, created_by_user_id, created_at, deleted_at
  )
  SELECT r.id, r.claim_id, r.kind, r.title, r.dm_human_user_id, r.dm_agent_code, r.created_by_user_id, r.created_at, r.deleted_at
    FROM rollback_117_ork_claim_chat_threads r
    JOIN ork_claims c ON c.id = r.claim_id;

  SELECT COUNT(*)::bigint INTO restored_threads
    FROM ork_claim_chat_threads t
   WHERE t.kind IN ('dm', 'group')
     AND t.id IN (SELECT r.id FROM rollback_117_ork_claim_chat_threads r JOIN ork_claims c ON c.id = r.claim_id);

  IF restored_threads <> expected_threads THEN
    RAISE EXCEPTION 'rollback_117: восстановлено % переписок (dm/group) из %', restored_threads, expected_threads;
  END IF;

  PERFORM setval(
    pg_get_serial_sequence('ork_claim_chat_threads', 'id'),
    (SELECT COALESCE(MAX(id), 1) FROM ork_claim_chat_threads)
  );

  INSERT INTO ork_claim_chat_thread_members (
    thread_id, member_kind, user_id, agent_code, manual_common, added_by_user_id, added_at, removed_at
  )
  SELECT m.thread_id, m.member_kind, m.user_id, m.agent_code, m.manual_common, m.added_by_user_id, m.added_at, m.removed_at
    FROM rollback_117_ork_claim_chat_thread_members m
    JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind IN ('dm', 'group');

  EXECUTE 'SELECT COUNT(*) FROM rollback_117_ork_claim_chat_messages msg
            JOIN rollback_117_ork_claim_chat_threads r ON r.id = msg.thread_id
            JOIN ork_claims c ON c.id = msg.claim_id'
    INTO expected_messages;

  INSERT INTO ork_claim_chat_messages (
    id, claim_id, stage, author_kind, author_user_id, author_name, author_role_label, agent_code, reply_to_id, text,
    created_at, thread_id, message_kind, b24_link
  )
  SELECT msg.id, msg.claim_id, msg.stage, msg.author_kind, msg.author_user_id, msg.author_name, msg.author_role_label,
         msg.agent_code, msg.reply_to_id, msg.text, msg.created_at, msg.thread_id, msg.message_kind, msg.b24_link
    FROM rollback_117_ork_claim_chat_messages msg
    JOIN ork_claim_chat_threads t ON t.id = msg.thread_id AND t.kind IN ('dm', 'group')
    JOIN ork_claims c ON c.id = msg.claim_id;

  SELECT COUNT(*)::bigint INTO restored_messages
    FROM ork_claim_chat_messages m
   WHERE m.id IN (
     SELECT msg.id
       FROM rollback_117_ork_claim_chat_messages msg
       JOIN ork_claim_chat_threads t ON t.id = msg.thread_id AND t.kind IN ('dm', 'group')
       JOIN ork_claims c ON c.id = msg.claim_id
   );

  IF restored_messages <> expected_messages THEN
    RAISE EXCEPTION 'rollback_117: восстановлено % личных сообщений из %', restored_messages, expected_messages;
  END IF;

  PERFORM setval(
    pg_get_serial_sequence('ork_claim_chat_messages', 'id'),
    GREATEST(
    (SELECT COALESCE(MAX(id), 1) FROM ork_claim_chat_messages),
    (SELECT COALESCE(MAX(msg.id), 1) FROM rollback_117_ork_claim_chat_messages msg)
  ));

  PERFORM setval(
    pg_get_serial_sequence('ork_claim_chat_thread_members', 'id'),
    (SELECT COALESCE(MAX(id), 1) FROM ork_claim_chat_thread_members)
  );

  DROP TABLE rollback_117_ork_claim_chat_messages;
  DROP TABLE rollback_117_ork_claim_chat_thread_members;
  DROP TABLE rollback_117_ork_claim_chat_threads;
END $$;

-- Backfill common threads for claims that already have chat messages
INSERT INTO ork_claim_chat_threads (claim_id, kind, created_at)
SELECT m.claim_id, 'common', MIN(m.created_at)
  FROM ork_claim_chat_messages m
 WHERE NOT EXISTS (
   SELECT 1 FROM ork_claim_chat_threads t
    WHERE t.claim_id = m.claim_id AND t.kind = 'common'
 )
 GROUP BY m.claim_id;

UPDATE ork_claim_chat_messages m
   SET thread_id = t.id
  FROM ork_claim_chat_threads t
 WHERE t.claim_id = m.claim_id
   AND t.kind = 'common'
   AND m.thread_id IS NULL;

-- Restore manually added common-group members and system lines archived on down.
DO $$
DECLARE
  expected_members BIGINT;
  restored_members BIGINT;
  expected_sys BIGINT;
  restored_sys BIGINT;
BEGIN
  IF to_regclass('public.rollback_117_ork_common_manual_members') IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO ork_claim_chat_threads (claim_id, kind)
  SELECT DISTINCT r.claim_id, 'common'
    FROM rollback_117_ork_common_manual_members r
    JOIN ork_claims c ON c.id = r.claim_id
   WHERE NOT EXISTS (
     SELECT 1 FROM ork_claim_chat_threads t WHERE t.claim_id = r.claim_id AND t.kind = 'common'
   );

  INSERT INTO ork_claim_chat_threads (claim_id, kind)
  SELECT DISTINCT r.claim_id, 'common'
    FROM rollback_117_ork_common_system_messages r
    JOIN ork_claims c ON c.id = r.claim_id
   WHERE NOT EXISTS (
     SELECT 1 FROM ork_claim_chat_threads t WHERE t.claim_id = r.claim_id AND t.kind = 'common'
   );

  EXECUTE 'SELECT COUNT(*) FROM rollback_117_ork_common_manual_members r JOIN ork_claims c ON c.id = r.claim_id'
    INTO expected_members;
  IF expected_members > 0 THEN
    INSERT INTO ork_claim_chat_thread_members (
      thread_id, member_kind, user_id, agent_code, manual_common, added_by_user_id, added_at, removed_at
    )
    SELECT t.id, r.member_kind, r.user_id, r.agent_code, TRUE, r.added_by_user_id, r.added_at, r.removed_at
      FROM rollback_117_ork_common_manual_members r
      JOIN ork_claims c ON c.id = r.claim_id
      JOIN ork_claim_chat_threads t ON t.claim_id = r.claim_id AND t.kind = 'common' AND t.deleted_at IS NULL;

    SELECT COUNT(*)::bigint INTO restored_members
      FROM rollback_117_ork_common_manual_members r
      JOIN ork_claims c ON c.id = r.claim_id
      JOIN ork_claim_chat_threads t ON t.claim_id = r.claim_id AND t.kind = 'common' AND t.deleted_at IS NULL
      JOIN ork_claim_chat_thread_members m ON m.thread_id = t.id
        AND m.member_kind = r.member_kind
        AND m.manual_common = TRUE
        AND m.user_id IS NOT DISTINCT FROM r.user_id
        AND m.agent_code IS NOT DISTINCT FROM r.agent_code
        AND m.added_by_user_id IS NOT DISTINCT FROM r.added_by_user_id
        AND m.added_at = r.added_at
        AND m.removed_at IS NOT DISTINCT FROM r.removed_at;

    IF restored_members <> expected_members THEN
      RAISE EXCEPTION 'rollback_117: восстановлено % участников общей группы из %', restored_members, expected_members;
    END IF;
  END IF;

  EXECUTE 'SELECT COUNT(*) FROM rollback_117_ork_common_system_messages r JOIN ork_claims c ON c.id = r.claim_id'
    INTO expected_sys;
  IF expected_sys > 0 THEN
    INSERT INTO ork_claim_chat_messages (
      id, claim_id, thread_id, stage, author_kind, author_user_id, author_name, author_role_label, agent_code, text,
      created_at, message_kind
    )
    SELECT r.id, r.claim_id, t.id, r.stage, r.author_kind, r.author_user_id, r.author_name, r.author_role_label,
           r.agent_code, r.text, r.created_at, 'system'
      FROM rollback_117_ork_common_system_messages r
      JOIN ork_claims c ON c.id = r.claim_id
      JOIN ork_claim_chat_threads t ON t.claim_id = r.claim_id AND t.kind = 'common' AND t.deleted_at IS NULL;

    SELECT COUNT(*)::bigint INTO restored_sys
      FROM ork_claim_chat_messages m
     WHERE m.id IN (SELECT r.id FROM rollback_117_ork_common_system_messages r JOIN ork_claims c ON c.id = r.claim_id);

    IF restored_sys <> expected_sys THEN
      RAISE EXCEPTION 'rollback_117: восстановлено % служебных строк общей группы из %', restored_sys, expected_sys;
    END IF;

    PERFORM setval(
      pg_get_serial_sequence('ork_claim_chat_messages', 'id'),
      GREATEST(
        (SELECT COALESCE(MAX(id), 1) FROM ork_claim_chat_messages),
        (SELECT COALESCE(MAX(r.id), 1) FROM rollback_117_ork_common_system_messages r)
      )
    );
  END IF;

  PERFORM setval(
    pg_get_serial_sequence('ork_claim_chat_thread_members', 'id'),
    (SELECT COALESCE(MAX(id), 1) FROM ork_claim_chat_thread_members)
  );

  DROP TABLE IF EXISTS rollback_117_ork_common_system_messages;
  DROP TABLE IF EXISTS rollback_117_ork_common_manual_members;
END $$;

CREATE INDEX IF NOT EXISTS ork_claim_chat_messages_thread_idx
  ON ork_claim_chat_messages (thread_id, id);

CREATE TABLE IF NOT EXISTS ork_claim_chat_message_receipts (
  id BIGSERIAL PRIMARY KEY,
  message_id BIGINT NOT NULL REFERENCES ork_claim_chat_messages (id) ON DELETE CASCADE,
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('human', 'agent')),
  recipient_user_id UUID NULL REFERENCES users (id),
  recipient_agent_code TEXT NULL,
  delivered_at TIMESTAMPTZ NULL,
  read_at TIMESTAMPTZ NULL,
  CONSTRAINT ork_claim_chat_message_receipts_who_chk CHECK (
    (recipient_kind = 'human' AND recipient_user_id IS NOT NULL AND recipient_agent_code IS NULL)
    OR (recipient_kind = 'agent' AND recipient_agent_code IS NOT NULL AND recipient_user_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_chat_message_receipts_human_uq
  ON ork_claim_chat_message_receipts (message_id, recipient_user_id)
  WHERE recipient_kind = 'human';

CREATE UNIQUE INDEX IF NOT EXISTS ork_claim_chat_message_receipts_agent_uq
  ON ork_claim_chat_message_receipts (message_id, recipient_agent_code)
  WHERE recipient_kind = 'agent';

CREATE OR REPLACE FUNCTION ork_claim_chat_messages_default_thread()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.thread_id IS NULL THEN
    INSERT INTO ork_claim_chat_threads (claim_id, kind)
    VALUES (NEW.claim_id, 'common')
    ON CONFLICT (claim_id) WHERE (kind = 'common') DO NOTHING;
    SELECT t.id INTO NEW.thread_id
      FROM ork_claim_chat_threads t
     WHERE t.claim_id = NEW.claim_id AND t.kind = 'common'
     LIMIT 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ork_claim_chat_messages_default_thread_tr ON ork_claim_chat_messages;
CREATE TRIGGER ork_claim_chat_messages_default_thread_tr
BEFORE INSERT ON ork_claim_chat_messages
FOR EACH ROW EXECUTE FUNCTION ork_claim_chat_messages_default_thread();

CREATE TABLE IF NOT EXISTS ork_claim_chat_thread_reads (
  thread_id BIGINT NOT NULL REFERENCES ork_claim_chat_threads (id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users (id),
  read_up_to_id BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (thread_id, user_id)
);

-- If archive tables remain, pre-backfill restore did not run (failure) — leave them for inspection.