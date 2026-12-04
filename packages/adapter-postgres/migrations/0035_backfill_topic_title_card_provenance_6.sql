SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10s';

INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources)
SELECT user_id, id, legacy_topic_title_card_sources() FROM topics
WHERE (hashtext(id) & 7) = 5
ON CONFLICT DO NOTHING;
