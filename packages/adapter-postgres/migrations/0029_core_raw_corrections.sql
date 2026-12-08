SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS core_raw_corrections (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  correction_id uuid NOT NULL,
  group_id uuid NOT NULL,
  client text NOT NULL,
  session_id text NOT NULL,
  message_id text NOT NULL,
  raw_id text NOT NULL,
  raw_digest text NOT NULL,
  message_mac text,
  content_mac text,
  start_utf16 integer NOT NULL,
  end_utf16 integer NOT NULL,
  after_text text NOT NULL,
  created_at_ms bigint NOT NULL,
  amends uuid,
  state text NOT NULL,
  save_id text,
  receipt jsonb,
  PRIMARY KEY (user_id, correction_id),
  CONSTRAINT core_raw_corrections_proof_pair CHECK ((message_mac IS NULL) = (content_mac IS NULL)),
  CONSTRAINT core_raw_corrections_range CHECK (0 <= start_utf16 AND start_utf16 < end_utf16),
  CONSTRAINT core_raw_corrections_state CHECK (state IN ('active', 'amended', 'withdrawn')),
  CONSTRAINT core_raw_corrections_receipt_pair CHECK ((save_id IS NULL) = (receipt IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS core_raw_corrections_save_idx
  ON core_raw_corrections (user_id, save_id) WHERE save_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS core_raw_corrections_raw_idx ON core_raw_corrections (user_id, raw_id);
CREATE INDEX IF NOT EXISTS core_raw_corrections_address_idx ON core_raw_corrections (user_id, client, session_id, message_id);
CREATE INDEX IF NOT EXISTS core_raw_corrections_lineage_idx
  ON core_raw_corrections (user_id, client, message_mac, content_mac) WHERE message_mac IS NOT NULL;

CREATE TABLE IF NOT EXISTS core_raw_applied_text (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  raw_id text NOT NULL,
  client text NOT NULL,
  session_id text NOT NULL,
  message_id text NOT NULL,
  applied_text text NOT NULL,
  applied_hash text NOT NULL,
  version integer NOT NULL CONSTRAINT core_raw_applied_text_version CHECK (version > 0),
  PRIMARY KEY (user_id, raw_id)
);

CREATE INDEX IF NOT EXISTS core_raw_applied_text_address_idx ON core_raw_applied_text (user_id, client, session_id, message_id);
CREATE INDEX IF NOT EXISTS core_raw_applied_text_search_idx ON core_raw_applied_text USING pgroonga (applied_text);
