-- migrate: retry-lock
-- The messages of a capture as they were written, until its Raw archive has them: an array in the order of
-- raw_request.messages, with null for a message that the conversion did not change. See 0037_core_raw_written.sql.
ALTER TABLE capture_events ADD COLUMN IF NOT EXISTS written jsonb;

CREATE OR REPLACE FUNCTION clear_capture_written() RETURNS trigger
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
    WHERE tgrelid = 'public.capture_events'::regclass AND tgname = 'capture_events_clear_stale_written' AND NOT tgisinternal
  ) THEN
    -- A title or a receipt can join the request before the archive is written, so only its messages count.
    -- Some requests are stored as one JSON string. Those are compared whole.
    CREATE TRIGGER capture_events_clear_stale_written BEFORE UPDATE OF raw_request ON public.capture_events
    FOR EACH ROW WHEN (NEW.written IS NOT NULL AND NEW.written IS NOT DISTINCT FROM OLD.written AND
      CASE WHEN jsonb_typeof(NEW.raw_request) = 'object' AND jsonb_typeof(OLD.raw_request) = 'object'
        THEN NEW.raw_request -> 'messages' IS DISTINCT FROM OLD.raw_request -> 'messages'
        ELSE NEW.raw_request IS DISTINCT FROM OLD.raw_request END)
    EXECUTE FUNCTION public.clear_capture_written();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.capture_events'::regclass AND tgname = 'capture_events_clear_completed_written' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER capture_events_clear_completed_written BEFORE UPDATE OF status ON public.capture_events
    FOR EACH ROW WHEN (NEW.status = 'completed' AND NEW.written IS NOT NULL)
    EXECUTE FUNCTION public.clear_capture_written();
  END IF;
END;
$$;
