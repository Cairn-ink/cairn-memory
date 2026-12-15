SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS core_text_mark_state (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  lease_token text,
  lease_until timestamptz,
  swept_key text,
  cursor text
);
