SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF pg_catalog.to_regclass('public.core_forgotten_sources') IS NULL THEN
    CREATE TABLE public.core_forgotten_sources (
      user_id text NOT NULL CONSTRAINT core_forgotten_sources_user_id_users_id_fk
        REFERENCES public.users (id) ON DELETE CASCADE,
      core_namespace text COLLATE "C",
      client text NOT NULL,
      session_id text NOT NULL,
      message_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  END IF;

  IF pg_catalog.to_regclass('public.core_forgotten_sources_address_idx') IS NULL THEN
    -- The prefix distinguishes a named namespace from the personal namespace.
    CREATE UNIQUE INDEX core_forgotten_sources_address_idx ON public.core_forgotten_sources
      (user_id, (COALESCE(':' || core_namespace, '')), client, session_id, message_id);
  END IF;
END;
$$;
