-- Journal for purged admin tasks (minimal retention after hard delete).

CREATE TABLE IF NOT EXISTS admin_task_journal (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  result_text TEXT,
  done_by UUID NULL,
  done_channel TEXT NULL,
  done_at TIMESTAMPTZ NOT NULL,
  purged_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS admin_task_journal_done_at_idx
  ON admin_task_journal (done_at DESC);