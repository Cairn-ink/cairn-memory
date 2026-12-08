SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE core_raw_corrections
  ADD COLUMN IF NOT EXISTS version integer NOT NULL
  CONSTRAINT core_raw_corrections_positive_version CHECK (version > 0);

CREATE UNIQUE INDEX IF NOT EXISTS core_raw_corrections_version_idx
  ON core_raw_corrections (user_id, raw_id, version);
