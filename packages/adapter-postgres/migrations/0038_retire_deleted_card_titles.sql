SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP FUNCTION IF EXISTS legacy_topic_title_card_sources();

-- Preserve the retired proof across a hard delete and subsequent ID replay.
CREATE OR REPLACE FUNCTION retire_deleted_card_titles() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.topic_title_card_provenance
  SET retired = true
  WHERE user_id = OLD.user_id AND NOT retired AND card_sources @> jsonb_build_array(jsonb_build_object('cardId', OLD.id));
  RETURN OLD;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.document_cards'::regclass AND tgname = 'retire_deleted_card_titles' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER retire_deleted_card_titles AFTER DELETE ON public.document_cards
    FOR EACH ROW WHEN (OLD.scope_id = OLD.user_id) EXECUTE FUNCTION public.retire_deleted_card_titles();
  END IF;
END;
$$;
