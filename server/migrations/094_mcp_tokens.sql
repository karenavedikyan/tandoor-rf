-- MCP analyst tokens (read-only LK integration). Apply only with owner approval.

CREATE TABLE mcp_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
  token_hash char(64) NOT NULL,
  created_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  expires_at timestamptz,
  CONSTRAINT mcp_tokens_label_trim CHECK (btrim(label) = label AND label <> '')
);

CREATE UNIQUE INDEX mcp_tokens_token_hash_active_uq
  ON mcp_tokens (token_hash)
  WHERE revoked_at IS NULL;

CREATE INDEX mcp_tokens_user_id_idx ON mcp_tokens (user_id);

CREATE TABLE mcp_audit_log (
  id bigserial PRIMARY KEY,
  token_id uuid REFERENCES mcp_tokens (id) ON DELETE SET NULL,
  token_label text NOT NULL,
  tool_name varchar(80) NOT NULL,
  status_code integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX mcp_audit_log_created_at_idx ON mcp_audit_log (created_at DESC);