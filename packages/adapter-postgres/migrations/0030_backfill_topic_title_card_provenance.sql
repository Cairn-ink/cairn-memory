-- migrate: batches
-- Separate the first and subsequent ranges so the primary key can seek to the checkpoint.
-- Lock keys before inserting proofs so concurrent deletes cannot race the foreign key.
WITH checkpoint AS MATERIALIZED (
  SELECT user_id, topic_id FROM topic_title_backfill_checkpoint WHERE singleton
), batch AS MATERIALIZED (
  SELECT * FROM (
    SELECT user_id, id FROM topics
    WHERE NOT EXISTS (SELECT 1 FROM checkpoint)
    ORDER BY user_id, id LIMIT 512 FOR KEY SHARE
  ) first_batch
  UNION ALL
  SELECT * FROM (
    SELECT user_id, id FROM topics
    WHERE (user_id, id) > (SELECT user_id, topic_id FROM checkpoint)
    ORDER BY user_id, id LIMIT 512 FOR KEY SHARE
  ) next_batch
), evidence AS MATERIALIZED (
  -- Placements lack a topic ID, and a card can contribute to another topic or its island.
  -- Cards can outlive placements, and amendments can outlive cards. Treat these as owner-level evidence.
  SELECT user_id, CASE
    WHEN (SELECT 1 FROM card_topics c WHERE c.user_id = owners.user_id LIMIT 1) IS NOT NULL
      OR (SELECT 1 FROM card_placements p WHERE p.user_id = owners.user_id LIMIT 1) IS NOT NULL
      OR (SELECT 1 FROM document_cards d WHERE d.scope_id = owners.user_id LIMIT 1) IS NOT NULL
      OR (SELECT 1 FROM core_document_card_amendments a WHERE a.user_id = owners.user_id LIMIT 1) IS NOT NULL
    THEN NULL ELSE '[]'::jsonb END AS card_sources
  FROM (SELECT DISTINCT user_id FROM batch) owners
), proofs AS (
  INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources)
  SELECT b.user_id, b.id, e.card_sources FROM batch b JOIN evidence e USING (user_id)
  ON CONFLICT DO NOTHING
), advance AS (
  INSERT INTO topic_title_backfill_checkpoint (user_id, topic_id)
  SELECT user_id, id FROM batch ORDER BY user_id DESC, id DESC LIMIT 1
  ON CONFLICT (singleton) DO UPDATE SET user_id = EXCLUDED.user_id, topic_id = EXCLUDED.topic_id
)
SELECT count(*) < 512 AS done FROM batch;
