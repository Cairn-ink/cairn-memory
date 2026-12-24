import type { TextDigest } from "../suppression-fact.mjs";
import type { Counters, MemoryKind, Receipt, Revision, Role, Scope } from "./common.d.ts";
import type { DocumentCardStore } from "./document-card.d.ts";
import type { DuplicateReadOptions } from "./memory-store.d.ts";
import type { Tx } from "./unit-of-work.d.ts";

export interface CaptureMessage {
  /** Client message id (free-form, ≤ 512 chars). */
  id: string;
  role: Role;
  /** Normalized (NFKC, no lone surrogates, no NUL) and redacted before it reaches a port. */
  content: string;
  /** The text as it was written (no lone surrogates, no NUL), when `content` is only its converted form. Core sets it for a store
   * that declared `originalText` when the service was created, to be stored beside `content` and shown.
   * A store returns it only while it still converts to `content`, and empties it in every write that changes `content`.
   * No comparison, search, digest or model reads it. */
  original?: string;
  occurredAtMs: number | null;
}

export interface CaptureKey {
  scope: Scope;
  client: string;
  sessionId: string;
  /** Idempotency key for the capture (hosted capture_id / engine event id). */
  eventId: string;
  /**
   * New admissions use the v2 digest of the exact prepared content, including whitespace.
   * An `event_payload_conflict` allows one retry in a new transaction with the legacy digest.
   * That retry can only replay. Identical payloads still replay legacy admissions in any namespace.
   * Differences in prepared whitespace conflict against v2 admissions for the same event.
   */
  payloadDigest: string;
}

export type ClaimResult =
  | { status: "claimed"; token: string }
  | { status: "duplicate" }
  | { status: "processing" }
  /** The capture was already admitted; core returns this stored result unchanged. */
  | { status: "rawReplay"; result: FinishResult };

/** Admission and lease of one capture. Runs inside UnitOfWork with pauseLock. */
export interface CaptureClaim {
  /** Stores the redacted messages as the admission row and outbox, under the pause lock and without taking a lease. A different digest for the same event throws event_payload_conflict. */
  admit?(tx: Tx, key: CaptureKey, messages: readonly CaptureMessage[], preparation?: object): Promise<
    { status: "admitted" | "duplicate" | "processing" } | { status: "rawReplay"; result: FinishResult }
  >;
  /** Loads the stored admission for the runner. */
  load?(tx: Tx, selection: Pick<CaptureKey, "scope" | "client" | "sessionId" | "eventId">): Promise<{ key: CaptureKey; messages: CaptureMessage[] } | null>;
  /** Read-only, per event. Without client, pending takes precedence over failed (with its code), then done. No row means unknown. */
  status?(tx: Tx, scope: Scope, eventId: string, client?: string): Promise<{ status: "pending" | "done" | "failed" | "unknown"; code?: string }>;
  claim(tx: Tx, key: CaptureKey, messages: readonly CaptureMessage[], options: { leaseMs: number; preparation?: object }): Promise<ClaimResult>;
  /** Releases a claim. retryable=false records a terminal code-only failure. */
  abandon(tx: Tx, token: string, failure: { code: string; retryable: boolean }): Promise<void>;
  /**
   * Called once per claim, before the first model dispatch. Marks the claim dispatched and
   * returns the token to use from now on (staged stores rotate it; others return it unchanged).
   * Fails if the lease was lost.
   */
  beginDispatch(tx: Tx, token: string): Promise<{ token: string }>;
}

export interface FinishItem {
  content: string;
  kind: MemoryKind;
  confidence: number;
  textHash: string;
  /** Addenda 5 and 13. Persist current digests and retained exact evidence with labels, pipelines and redaction versions. */
  digests?: TextDigest[];
  /** null when not embedded at write time (rule 10). */
  embedding: { model: string; vector: Float32Array } | null;
  receipts: Receipt[];
  /** Latest known occurrence time among the receipts, clamped to the core clock. */
  createdAtMs?: number;
}

export interface FinishResult {
  /** Owner index revision after the finish (public capture result key). */
  indexRevision: number;
  memories: Array<{ id: string; revision: Revision; outcome: "inserted" | "touched" | "changed" }>;
  /** Card put outcomes in admitted message order for an explicit document capture. */
  cards?: Array<{ id: string; status: Awaited<ReturnType<DocumentCardStore["put"]>>["status"] }>;
  suppressedCount: number;
  /** Zero-based positions in the `items` passed to `finish` that the write policy suppressed. */
  suppressedItems?: readonly number[];
  duplicateCount: number;
  counters: Counters;
}

/** Writes the capture's memories and completes the claim in one transaction. */
export interface CaptureFinish {
  /**
   * finish(tx, token, items) writes nothing and throws (code unpinned; the UnitOfWork rolls back) unless every receipt of every item maps to exactly one admitted message of this claim: same client and sessionId as the claim's key, and a messageId matching exactly one admitted position. That position must also be in the selection passed to the most recent assertEligible for this claim's key in the same transaction. A finish with no items needs no assertion. An item with no receipts is not bound (stated limit; core never sends one).
   */
  finish(tx: Tx, token: string, items: readonly FinishItem[], options?: DuplicateReadOptions): Promise<FinishResult>;
  /** Canonical IDs of the matched, retained capture receipts in input order. Null denotes no match. */
  retainedReceiptIds?(tx: Tx, scope: Scope, memoryId: string,
    receipts: readonly (Receipt & { excerpt: string })[]): Promise<readonly (string | null)[]>;
}

/** Which captured messages may reach the model and the archive. Fails closed on any doubt. */
export interface SourceFilter {
  /** True for a saved document that is judged as a whole. It is held back only if all of it is forgotten, with or without its title.
   * A memory of it that matches something forgotten is held back alone. By default every sentence of a source counts. */
  judgesWhole?(source: Pick<CaptureKey, "client" | "sessionId">): boolean;
  /** Only stores that reclassify an existing outbox at claim need a preparation there. */
  readonly prepareAtClaim?: boolean;
  /** Bind originals in this transaction. Only the returned closure can mark Core's scrubbed positions. */
  bindSourceCopies?(tx: Tx, key: CaptureKey, originals: readonly CaptureMessage[],
    eligible: readonly number[]): (withheld: readonly number[]) => void;
  /** Optional read-side optimization. The opaque token is only a hint. Writers revalidate
   * copies, effective facts and signer domains, or classify in the transaction. */
  prepareSourceDenials?(tx: Tx, key: CaptureKey, messages: readonly CaptureMessage[]): Promise<object | undefined>;
  /** Batch-relative positions denied by address or by the submitted copy. Required for stores
   * with durable source denials. Never changes archive eligibility. */
  deniedModelPositions?(tx: Tx, key: CaptureKey, messages: readonly CaptureMessage[], preparation?: object): Promise<number[]>;
  /** Returns the positions of messages that are eligible (not suppressed, not fenced, not windowed). */
  eligible(tx: Tx, key: CaptureKey, messages: readonly CaptureMessage[]): Promise<number[]>;
  /** Re-checks the same positions inside the write transaction; throws suppressed / lineage_fenced. */
  assertEligible(tx: Tx, key: CaptureKey, positions: readonly number[]): Promise<void>;
}

export interface RawCapture {
  /** Records message lineage (message MAC / span) for fork detection. */
  recordLineage(tx: Tx, key: CaptureKey, messages: readonly CaptureMessage[]): Promise<void>;
  /** False when the session is fenced (or lineage cannot be checked). */
  archiveAllowed(tx: Tx, key: CaptureKey): Promise<boolean>;
  archive(tx: Tx, key: CaptureKey, messages: readonly CaptureMessage[], preparation?: object): Promise<{ archived: number }>;
  /** Checks session, window, lineage and text eligibility, failing closed. Counts refused messages without storing them and ignores existing message ids. */
  importArchive?(tx: Tx, scope: Scope, session: Pick<CaptureKey, "client" | "sessionId">, messages: readonly CaptureMessage[], options?: {
    withheld?: readonly number[];
    /** Positions the caller withheld because forget-origin text matched the original content, a subset of withheld. */
    forgotten?: readonly number[];
  }): Promise<{ archived: number; existing: number; withheld: number }>;
  /** Records new forget-only source denials without applying archive gates or changing capture or Raw state. A retained row decides for its address. Otherwise a matching copy, including any caller-forgotten position, denies its address. */
  recordForgottenImportSources?(tx: Tx, scope: Scope, session: Pick<CaptureKey, "client" | "sessionId">,
    messages: readonly CaptureMessage[], options: {
      forgotten: readonly number[];
      /** Original text in message order, for forget-only matching. Never retained, unlike `CaptureMessage.original`. */
      originals?: readonly string[];
    }): Promise<{ denied: number }>;
}

/** Optional (capability stagedEvidence). */
export interface StagedEvidence {
  claimEvidence(tx: Tx, key: CaptureKey): Promise<{ claimId: string } | { status: "busy" }>;
  assertEvidence(tx: Tx, claimId: string): Promise<void>;
  release(tx: Tx, claimId: string): Promise<void>;
}

/** Optional (capability orderedCapture). */
export interface CausalStream {
  highWater(tx: Tx, scope: Scope, client: string, sessionId: string): Promise<number>;
  bind(tx: Tx, key: CaptureKey, sequence: number): Promise<void>;
  advance(tx: Tx, key: CaptureKey, sequence: number): Promise<void>;
  /** At most 13 candidate predecessors. */
  listCandidatePredecessors(tx: Tx, scope: Scope, query: { textHash: string }): Promise<Array<{ id: string; revision: Revision }>>;
}
