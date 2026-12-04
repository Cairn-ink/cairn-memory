SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10s';

-- Released stores only contain memory-made titles. Keep this rule available
-- across migration sessions until every batch has committed.
CREATE OR REPLACE FUNCTION legacy_topic_title_card_sources() RETURNS jsonb
  LANGUAGE sql IMMUTABLE AS $$ SELECT '[]'::jsonb $$;

-- Each hash bucket has its own transaction and migration ledger entry.
INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources)
SELECT user_id, id, legacy_topic_title_card_sources() FROM topics
WHERE (hashtext(id) & 7) = 0
ON CONFLICT DO NOTHING;
