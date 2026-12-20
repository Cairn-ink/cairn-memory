-- migrate: retry-lock
ALTER TABLE memories ADD COLUMN IF NOT EXISTS core_text_marks jsonb;

CREATE OR REPLACE FUNCTION clear_stale_core_text_marks() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.text IS DISTINCT FROM OLD.text AND NEW.core_text_marks IS NOT DISTINCT FROM OLD.core_text_marks THEN
    NEW.core_text_marks := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.memories'::regclass AND tgname = 'memories_clear_stale_core_text_marks' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER memories_clear_stale_core_text_marks BEFORE UPDATE OF text ON public.memories
    FOR EACH ROW EXECUTE FUNCTION public.clear_stale_core_text_marks();
  END IF;
END;
$$;
