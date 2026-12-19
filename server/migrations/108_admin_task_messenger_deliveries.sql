-- Messenger delivery refs for admin task notifications (edit-after-resolve).

CREATE TABLE IF NOT EXISTS admin_task_messenger_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES admin_tasks (id) ON DELETE CASCADE,
  admin_user_id UUID NOT NULL REFERENCES users (id),
  channel TEXT NOT NULL CHECK (channel IN ('max', 'telegram')),
  messenger_user_id TEXT NOT NULL,
  message_ref TEXT,
  chat_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  outbox_idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (task_id, admin_user_id, channel, messenger_user_id)
);

CREATE INDEX IF NOT EXISTS admin_task_messenger_deliveries_task_idx
  ON admin_task_messenger_deliveries (task_id);