export type ErrorKind =
  | "invalid_input" | "not_found" | "conflict" | "paused" | "denied"
  | "unavailable" | "retryable" | "limit" | "internal";

export declare const ERROR_KINDS: readonly ErrorKind[];

export type ErrorCode =
  | "invalid_input" | "invalid_state" | "invalid_cursor" | "invalid_window" | "invalid_model_output"
  | "not_found"
  | "revision_conflict" | "memory_conflict" | "memory_historical" | "cursor_stale" | "snapshot_stale" | "fact_conflict"
  | "capture_paused" | "capture_explicit_only" | "capture_evidence_closed"
  | "suppressed" | "session_blocked" | "lineage_fenced" | "ineligible" | "authority_required"
  | "fingerprint_unavailable" | "fingerprint_key_mismatch" | "raw_lineage_unavailable"
  | "local_raw_hide_anchor_missing" | "index_unavailable" | "capability_unavailable" | "model_unavailable"
  | "host_write_hook_failed" | "commit_outcome_unknown" | "store_newer_than_runtime"
  | "storage_busy" | "storage_error" | "provider_error" | "forget_key_unavailable" | "embedding_failed"
  | "lineage_closure_limit" | "response_too_large" | "rate_limited"
  | "internal_error"
  | "event_payload_conflict" | "stale_admission" | "generation_conflict"
  | "memory_suppressed" | "memory_not_found" | "storage_transaction_active"
  | "lock_timeout" | "statement_timeout" | "database_error" | "ingest_inputs_changed" | "capture_disabled"
  | "context_item_too_large" | "conflict_limit" | "supersession_limit" | "invalid_ref"
  | "invalid_text" | "extraction_failed" | "source_excluded" | "context_budget_exceeded" | "evidence_unavailable"
  | "model_not_configured" | "model_timeout" | "model_cancelled" | "token_count_unavailable"
  | "rationale_failed" | "rationale_limit"
  | "qualification_failed" | "reconciliation_failed" | "classification_failed"
  | "moc_title_conflict" | "topic_index_moved";

export declare const ERROR_CODES: Readonly<Record<ErrorCode, ErrorKind>>;
export declare const TOPIC_RETRYABLE_CODES: readonly ErrorCode[];

/** The message is the code only. */
export declare class CoreError extends Error {
  constructor(code: ErrorCode);
  readonly name: "CoreError";
  readonly code: ErrorCode;
  readonly kind: ErrorKind;
  /** A read may mark a refusal retryable even when its error code defaults to false. */
  readonly retryable: boolean;
}

export declare function isCoreError(error: unknown): error is CoreError;
export declare function isErrorCode(code: unknown): code is ErrorCode;
/** CoreError passes through; an own known `code` is kept; then the adapter's native map; else fallback. */
export declare function toCoreError(error: unknown, nativeMap?: Readonly<Record<string, ErrorCode>>, fallback?: ErrorCode): CoreError;
