-- migrate: retry-lock
LOCK TABLE public.topics IN SHARE ROW EXCLUSIVE MODE NOWAIT;

CREATE TABLE IF NOT EXISTS topic_title_card_provenance (
  user_id text NOT NULL,
  topic_id text NOT NULL,
  card_sources jsonb,
  retired boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, topic_id),
  FOREIGN KEY (user_id, topic_id) REFERENCES topics (user_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS topic_title_backfill_checkpoint (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  user_id text NOT NULL,
  topic_id text NOT NULL
);

CREATE OR REPLACE FUNCTION mark_uncertified_topic_title() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  -- Persist the missing proof so the backfill cannot certify this title.
  INSERT INTO public.topic_title_card_provenance (user_id, topic_id, card_sources)
  VALUES (NEW.user_id, NEW.id, NULL)
  ON CONFLICT (user_id, topic_id) DO UPDATE SET card_sources = NULL;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.topics'::regclass AND tgname = 'mark_uncertified_topic_title' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER mark_uncertified_topic_title AFTER INSERT OR UPDATE OF title ON public.topics
    FOR EACH ROW WHEN (pg_catalog.current_setting('cairn.topic_title_proof', true) IS DISTINCT FROM 'on')
    EXECUTE FUNCTION public.mark_uncertified_topic_title();
  END IF;
END;
$$;
