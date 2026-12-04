SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10s';

-- Released stores only contain memory-made titles.
CREATE OR REPLACE FUNCTION pg_temp.legacy_topic_title_card_sources() RETURNS jsonb
  LANGUAGE sql IMMUTABLE AS $$ SELECT '[]'::jsonb $$;

INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources)
SELECT user_id, id, pg_temp.legacy_topic_title_card_sources() FROM topics
ON CONFLICT DO NOTHING;
