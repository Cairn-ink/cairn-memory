-- migrate: retry-lock
-- A memory as it was written. This version of the software does not write the column. See 0037_core_raw_written.sql.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS written_text text;

CREATE OR REPLACE FUNCTION clear_stale_memory_written() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.written_text := NULL;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.memories'::regclass AND tgname = 'memories_clear_stale_written' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER memories_clear_stale_written BEFORE UPDATE OF text ON public.memories
    FOR EACH ROW WHEN (NEW.text IS DISTINCT FROM OLD.text AND NEW.written_text IS NOT DISTINCT FROM OLD.written_text)
    EXECUTE FUNCTION public.clear_stale_memory_written();
  END IF;
END;
$$;
