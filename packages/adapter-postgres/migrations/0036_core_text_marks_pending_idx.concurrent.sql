CREATE INDEX CONCURRENTLY IF NOT EXISTS memories_core_text_marks_pending_idx
  ON memories (user_id, id)
  WHERE core_text_marks IS NULL OR jsonb_typeof(core_text_marks->'revision') IS DISTINCT FROM 'number' OR (core_text_marks->>'revision') IS DISTINCT FROM revision::text;
