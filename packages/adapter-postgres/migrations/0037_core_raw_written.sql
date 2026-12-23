-- migrate: retry-lock
-- A message as it was written, when content holds only its converted form.
-- The trigger empties it with content, also for a version of the software that does not know the column.
ALTER TABLE raw_messages ADD COLUMN IF NOT EXISTS written text;

CREATE OR REPLACE FUNCTION clear_stale_raw_written() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.written := NULL;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.raw_messages'::regclass AND tgname = 'raw_messages_clear_stale_written' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER raw_messages_clear_stale_written BEFORE UPDATE OF content ON public.raw_messages
    FOR EACH ROW WHEN (NEW.content IS DISTINCT FROM OLD.content AND NEW.written IS NOT DISTINCT FROM OLD.written)
    EXECUTE FUNCTION public.clear_stale_raw_written();
  END IF;
END;
$$;
