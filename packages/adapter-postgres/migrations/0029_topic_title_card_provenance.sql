SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE topic_title_card_provenance (
  user_id text NOT NULL,
  topic_id text NOT NULL,
  card_sources jsonb,
  retired boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, topic_id),
  FOREIGN KEY (user_id, topic_id) REFERENCES topics (user_id, id) ON DELETE CASCADE
);

-- Released stores only contain memory-made titles.
CREATE FUNCTION pg_temp.legacy_topic_title_card_sources() RETURNS jsonb
  LANGUAGE sql IMMUTABLE AS $$ SELECT '[]'::jsonb $$;

INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources)
SELECT user_id, id, pg_temp.legacy_topic_title_card_sources() FROM topics;

-- Preserve the retired proof across a hard delete and subsequent ID replay.
CREATE FUNCTION retire_deleted_card_titles() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.topic_title_card_provenance
  SET retired = true
  WHERE user_id = OLD.user_id AND NOT retired AND card_sources @> jsonb_build_array(jsonb_build_object('cardId', OLD.id));
  RETURN OLD;
END;
$$;

CREATE TRIGGER retire_deleted_card_titles AFTER DELETE ON document_cards
FOR EACH ROW WHEN (OLD.scope_id = OLD.user_id) EXECUTE FUNCTION retire_deleted_card_titles();
