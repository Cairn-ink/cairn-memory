-- migrate: retry-lock
-- The title and the body of a card as they were written. See 0037_core_raw_written.sql.
ALTER TABLE document_cards
  ADD COLUMN IF NOT EXISTS written_title text,
  ADD COLUMN IF NOT EXISTS written_body text;

CREATE OR REPLACE FUNCTION clear_stale_card_written() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.title IS DISTINCT FROM OLD.title AND NEW.written_title IS NOT DISTINCT FROM OLD.written_title THEN
    NEW.written_title := NULL;
  END IF;
  IF NEW.body IS DISTINCT FROM OLD.body AND NEW.written_body IS NOT DISTINCT FROM OLD.written_body THEN
    NEW.written_body := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.document_cards'::regclass AND tgname = 'document_cards_clear_stale_written' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER document_cards_clear_stale_written BEFORE UPDATE OF title, body ON public.document_cards
    FOR EACH ROW WHEN (NEW.written_title IS NOT NULL OR NEW.written_body IS NOT NULL)
    EXECUTE FUNCTION public.clear_stale_card_written();
  END IF;
END;
$$;
