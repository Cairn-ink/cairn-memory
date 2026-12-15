CREATE INDEX CONCURRENTLY IF NOT EXISTS memories_core_text_marks_pending_idx
  ON memories (user_id, id)
  WHERE core_text_marks IS NULL OR (core_text_marks->>'revision')::bigint IS DISTINCT FROM revision;
