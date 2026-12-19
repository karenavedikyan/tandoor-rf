-- Admin tasks: optional outcome metadata for decisions from LK (additive columns only).

ALTER TABLE admin_tasks
  ADD COLUMN IF NOT EXISTS result_text TEXT,
  ADD COLUMN IF NOT EXISTS done_by UUID REFERENCES users (id),
  ADD COLUMN IF NOT EXISTS done_channel TEXT;