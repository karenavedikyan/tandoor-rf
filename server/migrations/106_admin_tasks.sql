-- Admin tasks: actionable items for LK administrators (notifications + reminder worker).
-- Additive only: creates admin_tasks table.

CREATE TABLE IF NOT EXISTS admin_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('kb', 'ork', 'access')),
  title TEXT NOT NULL,
  todo TEXT NOT NULL,
  path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  done_at TIMESTAMPTZ,
  last_notified_at TIMESTAMPTZ,
  notify_count INT NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS admin_tasks_open_kind_dedupe_uq
  ON admin_tasks (kind, dedupe_key)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS admin_tasks_open_created_idx
  ON admin_tasks (created_at DESC)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS admin_tasks_done_created_idx
  ON admin_tasks (done_at DESC NULLS LAST)
  WHERE status = 'done';