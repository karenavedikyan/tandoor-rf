-- Knowledge base (База знаний) and Librarian agent queue.

CREATE TABLE IF NOT EXISTS kb_departments (
  code TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT kb_departments_code_trimmed CHECK (code = BTRIM(code) AND code <> '')
);

CREATE TABLE IF NOT EXISTS kb_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  body_text TEXT NOT NULL DEFAULT '',
  fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  entry_type TEXT NOT NULL,
  departments TEXT[] NOT NULL DEFAULT '{}'::text[],
  tags TEXT[] NOT NULL DEFAULT '{}'::text[],
  status TEXT NOT NULL DEFAULT 'draft'
    CONSTRAINT kb_entries_status_check CHECK (status IN ('draft', 'review', 'approved', 'archive')),
  merged_count INTEGER NOT NULL DEFAULT 0,
  created_by UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT kb_entries_title_trimmed CHECK (title = BTRIM(title) AND title <> '')
);

CREATE INDEX IF NOT EXISTS kb_entries_status_idx ON kb_entries (status);
CREATE INDEX IF NOT EXISTS kb_entries_type_idx ON kb_entries (entry_type);
CREATE INDEX IF NOT EXISTS kb_entries_updated_idx ON kb_entries (updated_at DESC);

CREATE TABLE IF NOT EXISTS kb_entry_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id UUID NOT NULL REFERENCES kb_entries (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CONSTRAINT kb_entry_sources_kind_check CHECK (kind IN ('file', 'link', 'web', 'note')),
  name TEXT NOT NULL DEFAULT '',
  url TEXT,
  author_label TEXT NOT NULL DEFAULT '',
  author_user_id UUID REFERENCES users (id) ON DELETE SET NULL,
  upload_id UUID,
  source_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS kb_entry_sources_entry_idx ON kb_entry_sources (entry_id, created_at);

CREATE TABLE IF NOT EXISTS kb_entry_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id UUID NOT NULL REFERENCES kb_entries (id) ON DELETE CASCADE,
  version_n INTEGER NOT NULL,
  author_label TEXT NOT NULL,
  author_user_id UUID REFERENCES users (id) ON DELETE SET NULL,
  change_summary TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (entry_id, version_n)
);

CREATE INDEX IF NOT EXISTS kb_entry_versions_entry_idx ON kb_entry_versions (entry_id, version_n DESC);

CREATE TABLE IF NOT EXISTS kb_entry_related (
  entry_id UUID NOT NULL REFERENCES kb_entries (id) ON DELETE CASCADE,
  related_entry_id UUID NOT NULL REFERENCES kb_entries (id) ON DELETE CASCADE,
  PRIMARY KEY (entry_id, related_entry_id),
  CONSTRAINT kb_entry_related_distinct CHECK (entry_id <> related_entry_id)
);

CREATE TABLE IF NOT EXISTS kb_uploads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  author_user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CONSTRAINT kb_uploads_kind_check CHECK (kind IN ('file', 'link', 'note')),
  name TEXT NOT NULL DEFAULT '',
  url TEXT,
  note_text TEXT,
  mime_type TEXT,
  byte_size INTEGER,
  state TEXT NOT NULL DEFAULT 'queue'
    CONSTRAINT kb_uploads_state_check CHECK (state IN ('queue', 'done', 'ask', 'conf')),
  result_text TEXT,
  blocked_by_question_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS kb_uploads_author_idx ON kb_uploads (author_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS kb_uploads_state_idx ON kb_uploads (state, created_at) WHERE state = 'queue';

CREATE TABLE IF NOT EXISTS kb_upload_blobs (
  upload_id UUID PRIMARY KEY REFERENCES kb_uploads (id) ON DELETE CASCADE,
  content BYTEA NOT NULL,
  CONSTRAINT kb_upload_blobs_size CHECK (octet_length(content) <= 20971520)
);

CREATE TABLE IF NOT EXISTS kb_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CONSTRAINT kb_questions_kind_check CHECK (kind IN ('conflict', 'dup', 'private', 'web')),
  title TEXT NOT NULL,
  entry_id UUID REFERENCES kb_entries (id) ON DELETE SET NULL,
  upload_id UUID REFERENCES kb_uploads (id) ON DELETE SET NULL,
  variant_a JSONB NOT NULL DEFAULT '{}'::jsonb,
  variant_b JSONB,
  hint_text TEXT,
  url TEXT,
  state TEXT NOT NULL DEFAULT 'open'
    CONSTRAINT kb_questions_state_check CHECK (state IN ('open', 'accepted', 'rejected', 'answered')),
  result TEXT,
  comment_text TEXT,
  decided_by UUID REFERENCES users (id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS kb_questions_state_idx ON kb_questions (state, created_at DESC);

ALTER TABLE kb_uploads
  ADD CONSTRAINT kb_uploads_blocked_question_fk
  FOREIGN KEY (blocked_by_question_id) REFERENCES kb_questions (id) ON DELETE SET NULL;

INSERT INTO kb_departments (code, title, sort_order) VALUES
  ('ork', 'ОРК', 10),
  ('sales', 'Продажи', 20),
  ('prod', 'Производство и фабрики', 30),
  ('log', 'Логистика и склад', 40),
  ('inst', 'Доставка и установка', 50),
  ('gen', 'Общее', 60)
ON CONFLICT (code) DO NOTHING;