-- migrate: retry-lock
CREATE TABLE IF NOT EXISTS core_text_mark_state (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  lease_token text,
  lease_until timestamptz,
  swept_key text,
  verified_at timestamptz,
  pending_cursor text,
  cursor text
);
