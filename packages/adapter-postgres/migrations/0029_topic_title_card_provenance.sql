SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS topic_title_card_provenance (
  user_id text NOT NULL,
  topic_id text NOT NULL,
  card_sources jsonb,
  retired boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, topic_id),
  FOREIGN KEY (user_id, topic_id) REFERENCES topics (user_id, id) ON DELETE CASCADE
);
