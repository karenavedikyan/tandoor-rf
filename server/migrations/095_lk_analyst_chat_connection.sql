-- LK analyst chat agent connections (admin-managed; keys encrypted at rest).

CREATE TYPE lk_analyst_chat_connection_type AS ENUM (
  'evo',
  'openai_compatible',
  'anthropic',
  'perplexity'
);

CREATE TABLE lk_analyst_chat_connection (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type lk_analyst_chat_connection_type NOT NULL,
  label text NOT NULL,
  api_url text,
  model text,
  api_key_encrypted text NOT NULL,
  key_mask text NOT NULL,
  is_active boolean NOT NULL DEFAULT false,
  created_by_user_id uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  CONSTRAINT lk_analyst_chat_connection_label_trim CHECK (
    btrim(label) = label AND char_length(label) BETWEEN 1 AND 120
  ),
  CONSTRAINT lk_analyst_chat_connection_key_mask_trim CHECK (
    btrim(key_mask) = key_mask AND char_length(key_mask) BETWEEN 4 AND 32
  )
);

CREATE UNIQUE INDEX lk_analyst_chat_connection_one_active_uq
  ON lk_analyst_chat_connection ((true))
  WHERE is_active AND disabled_at IS NULL;

CREATE INDEX lk_analyst_chat_connection_created_at_idx
  ON lk_analyst_chat_connection (created_at DESC);