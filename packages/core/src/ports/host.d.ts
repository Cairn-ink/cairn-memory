import type { Capabilities } from "../capabilities.mjs";
import type { ErrorCode } from "../errors.mjs";
import type { CallOptions, Counters, ItemRef, MemoryKind, MemoryRow, Namespace, Origin, OwnerId, Receipt, Revision, Role, Scope, SortKeyUs, SourceRef } from "./common.d.ts";
import type { CaptureMessage } from "./capture.d.ts";
import type { DocumentCardAmendment, StoredDocumentCardRecord } from "./document-card.d.ts";
import type { RawSegment, RetrievalScope } from "./retrieval.d.ts";
import type { RawAppliedRef, RawAppliedResult, RawCorrectionAddress, RawCorrectionExportView } from "./raw-corrections.d.ts";
import type { Tx } from "./unit-of-work.d.ts";
import type { StorageAdapter } from "./index.d.ts";
import type { documentCardAmendmentVisible } from "../routing/amendments.mjs";
import type { DocumentCardFindItem } from "../routing/index.mjs";
import type { UndoImportInput, UndoImportResult } from "./imports.d.ts";

export interface SessionStartGroup {
  /** Hosted v1: commitments is disabled, the other groups are enabled. */
  enabled: boolean;
  items: MemoryRow[];
  returned: number;
  complete: boolean;
  budgetExhausted: boolean;
}

/** Published session-start v1 (hosted wire: SessionContext). Packed by core with o200k counting. */
export interface SessionContext {
  framing: string;
  namespace: Namespace;
  /** Hosted wire: integer index revision. */
  indexRevision: number;
  groups: {
    nextSteps: SessionStartGroup;
    commitments: SessionStartGroup;
    background: SessionStartGroup;
    procedural: SessionStartGroup;
  };
}

export interface ImportMemory {
  text: string;
  kind: MemoryKind;
  createdAtMs?: number;
}

export interface ImportRawSession {
  client: string;
  sessionId: string;
  messages: CaptureMessage[];
}

export interface ImportResult {
  imported: number;
  duplicate: number;
  suppressed: number;
  invalid: number;
}

export type Layer = { count: number; code?: ErrorCode } & (
  { status: "ok" | "unavailable"; nextCursor?: string | null } |
  { status: "not_searched"; nextCursor?: never }
);

interface FindOptions {
  limit?: number;
  kinds?: ("memory" | "card" | "raw")[];
  clients?: string[];
  sinceMs?: number;
  untilMs?: number;
  /** An empty map pages the requested kinds from the start. A nonempty map continues only its layers. */
  cursors?: Partial<Record<"memory" | "card" | "raw", string>>;
}

interface FindResult {
  memories: MemoryRow[];
  cards: DocumentCardFindItem[];
  raw: RawSegment[];
  layers: { memory: Layer; card: Layer; raw: Layer };
}

export type CardReadResult = { status: "not_found" } | {
  status: "found";
  card: Pick<StoredDocumentCardRecord, "id" | "body" | "date"> & {
    title: string | null;
    origin: NonNullable<StoredDocumentCardRecord["origin"]> | null;
    sourceClient: string | null;
    sourceMemoryIds: string[];
  };
};

export type ContextReadType = "memory" | "card";
export type ContextReadIntent = "current" | "history";
export type InspectState = "active" | "historical";

/** Trusted selection supplied by the host, with access generations aligned to namespaces. */
export interface ContextReadSet extends Pick<RetrievalScope, "owner" | "namespaces"> {
  readonly accessGenerations: readonly number[];
}

export interface ContextReadSelection {
  types: readonly ContextReadType[];
  intent: ContextReadIntent;
}

export interface ContextReadQuery extends ContextReadSelection {
  query: string;
  semantic?: boolean;
  deadlineMs?: number;
}

export interface FindCandidatesInput extends ContextReadQuery {
  limit?: number;
  cursor?: string;
}

export interface ContextMemoryRef {
  type: "memory";
  scope: Scope;
  id: string;
  revision: Revision;
}

export interface ContextCardRef {
  type: "card";
  scope: Scope;
  id: string;
  revision: Revision;
  bodyRevision: Revision;
}

export type ContextReadRef = ContextMemoryRef | ContextCardRef;

export type FetchEvidenceInput = {
  refs: readonly ContextReadRef[];
  intent: ContextReadIntent;
  /** Aligned compact-ref prefixes. Null entries came from qualified refs. */
  fences?: readonly (string | null)[];
  snapshot?: never;
  representation?: never;
  responseByteLimit?: number;
} | {
  snapshot: string;
  refs?: never;
  intent?: never;
  fences?: never;
  /** Require the snapshot to bind this compact representation. */
  representation?: ContextCompactRepresentation;
  responseByteLimit?: number;
};

/** Redeem a signed current linked-card reference. */
export interface FetchCardPageInput {
  ref: string;
  cursor?: string;
}

export interface FetchCardPageResult {
  framing: string;
  title: string | null;
  page: { text: string; start: number; end: number; totalUnits: number; nextCursor: string | null; left: string };
}

export type ContextAssemblyPolicy = "rank-first-whole-v1" | "coverage-first-v1" | "rank-first-first-source-v1";
export type ContextAssemblyRepresentation = "representation-v2-dated" | "representation-v2";
export type ContextCompactRepresentation = "memory-compact-v1" | "context-compact-v2";
export interface ReadContextInput extends ContextReadQuery {
  budget?: { maxTokens?: number; maxItems?: number };
  policy?: { id: ContextAssemblyPolicy };
  representation?: ContextAssemblyRepresentation;
  /** Use the separately qualified Raw channel. Defaults to true. */
  raw?: boolean;
}

/** Engine API opt-in. */
export interface ReadCompactContextInput extends Omit<ReadContextInput, "intent" | "types" | "representation" | "raw"> {
  intent: "current";
  types: readonly ["memory"];
  representation: "memory-compact-v1";
  raw: false;
}

/** Engine API opt-in with optional linked documents. */
export interface ReadCompactContextV2Input extends Omit<ReadCompactContextInput, "types" | "representation"> {
  types: readonly ["memory"] | readonly ["memory", "card"] | readonly ["card", "memory"];
  representation: "context-compact-v2";
  includeCardFetchRefs?: true;
}

export interface ContextReadChannel {
  state: "ready" | "unavailable" | "disabled" | "absent" | "timeout";
  causes: readonly ("unavailable" | "disabled" | "absent" | "timeout" | "card_index_rebuilding")[];
}

export interface ContextReadMaintenance {
  available: boolean;
  state: "ready" | "rebuilding";
  buildState: "ready" | "rebuilt" | "rebuilding";
  reason: "missing" | "corrupt" | "wrong-store" | "incompatible" | null;
  progress: { phase: number; checkpoint: number; sequence: number; baseSequence: number } | null;
  /** Remaining namespace scans plus publication for a pending card index. */
  cardPendingUnits?: number;
}

export interface ContextReadCoverage {
  status: "complete" | "partial" | "unavailable";
  byType: Partial<Record<ContextReadType, {
    eligible: number | null;
    indexed: number | null;
    embedded: number | null;
    scanned: number | null;
    embeddedFraction: number | null;
    scannedFraction: number | null;
  }>>;
  freshness: "current" | "unverified";
  maintenance: ContextReadMaintenance;
  depths: { lexical: number; semantic: number };
  omitted: { lexical: number | null; semantic: number | null; horizon: number | null };
  stops: { deadline: boolean; budget: boolean };
}

export interface ContextCandidateDiagnostics {
  channels: { lexical: ContextReadChannel; semantic: ContextReadChannel };
  coverage: ContextReadCoverage;
  trace: {
    requested: "lexical" | "hybrid";
    effective: "lexical" | "hybrid";
    family: "local";
    preset: "rrf-k60-d12" | "rrf-k60-d64-compact";
    embedder: string | null;
    tokenizer: "hr1-t1-v1";
    representation: "candidate-text-v1";
    cardWeights?: readonly [lexical: number, semantic: number];
    cardWeightsRule?: "max-v1";
    timings: { maintenanceMs: number; lexicalMs: number; semanticPreflightMs: number; embeddingMs: number; fusionMs: number };
    maintenance?: Counters;
  };
}

export interface FindCandidatesResult extends ContextCandidateDiagnostics {
  version: "context-read-v1";
  items: readonly {
    ref: ContextReadRef;
    rank: number;
    fusionScore: number | null;
    channels: { lexical: { rank: number; rawScore: number } | null; semantic: { rank: number; rawScore: number } | null };
  }[];
  nextCursor: string | null;
}

export interface LexicalFindCandidatesResult extends FindCandidatesResult {
  trace: FindCandidatesResult["trace"] & { effective: "lexical"; embedder: null };
  items: readonly (FindCandidatesResult["items"][number] & {
    fusionScore: null;
    channels: { lexical: { rank: number; rawScore: number }; semantic: null };
  })[];
}

/** Bounded adjunct data already qualified by the store, such as filing and support details. */
export type ContextReadData = null | boolean | number | string | readonly ContextReadData[] |
  { readonly [key: string]: ContextReadData };
export type ContextReadFields = Readonly<Record<string, ContextReadData>>;

export interface InspectMemoryMetadata {
  id: string;
  scope: Scope;
  revision: Revision;
  kind: MemoryKind;
  origin: Origin;
  confidence: number;
  state: InspectState;
  filing: { status: "filed" | "unfiled" };
  reviewState?: string;
  receiptCount: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface InspectReceipt extends Receipt {
  id: string;
  excerpt: string;
  /** Legacy alias for the source message ID. */
  eventId: string;
  /** Receipt insertion time, distinct from the source event time. */
  createdAtMs: number;
}

export interface InspectListInput {
  memoryId?: never;
  states?: readonly InspectState[];
  limit?: number;
  cursor?: string;
  includeQualification?: never;
  receiptLimit?: never;
  receiptCursor?: never;
}

export interface InspectItemInput {
  memoryId: string;
  includeQualification?: boolean;
  receiptLimit?: number;
  receiptCursor?: string;
  states?: never;
  limit?: never;
  cursor?: never;
}

export interface InspectListResult {
  mode: "list";
  memories: readonly InspectMemoryMetadata[];
  nextCursor: string | null;
  exhausted: boolean;
}

export interface InspectItemEvidence {
  memory: InspectMemoryMetadata & { text: string };
  receipts: readonly InspectReceipt[];
  placements: readonly ContextReadFields[];
  conflicts: readonly ContextReadFields[];
  qualification?: ContextReadFields | null;
  procedural?: {
    tagRevision: Revision;
    procedural: boolean;
    origin: Origin | null;
    anchors: readonly { receiptId: string; digest: string; start: number; end: number }[];
  } | null;
  supersession?: ContextReadFields;
}

export interface InspectItemResult extends InspectItemEvidence {
  mode: "item";
  nextReceiptCursor: string | null;
  exhausted: boolean;
}

export interface ContextMemoryMetadata {
  state: InspectState;
  reviewState: string;
  filing: InspectMemoryMetadata["filing"];
  kind: MemoryKind;
  origin: Origin;
  confidence: number;
}

export interface ContextReceiptIdentity {
  scope: Scope;
  memoryId: string;
  memoryRevision: Revision;
  receiptId: string;
}

export interface ContextReceiptSource extends ContextReceiptIdentity {
  type: "receipt";
  contentIdentity: string;
  completeness: "excerpt-only";
}

export interface ContextReceiptCoverage {
  status: "complete" | "budget_exhausted";
  included: number;
  omitted: number | null;
}

export interface ContextMemoryEvidence extends ContextMemoryMetadata {
  type: "memory";
  ref: ContextMemoryRef;
  text: string;
  qualification: ContextReadFields | null;
  provenance: {
    sources: readonly ContextReceiptSource[];
    sourceAccess: "available" | "unavailable-for-noncurrent-memory";
    receiptMetadata: readonly Omit<ContextReceiptIdentity, "scope">[];
    completeness: "excerpt-only";
    conversationCoverage: "unknown";
    meaning: "unassessed";
    attribution: { status: string; commitment: string };
    corroboration: "not-assessed";
    coverage: ContextReceiptCoverage;
  };
}

export interface ContextCardEvidence {
  type: "card";
  ref: ContextCardRef;
  title: string;
  body: string;
  state: string;
  support: ContextReadFields;
  origin: string;
  qualification: ContextReadFields;
  provenance: ContextReadFields;
  bindings: readonly ContextReadFields[];
  triggerMemoryRefs: readonly ContextMemoryRef[];
  builtAt?: string;
  clusterKey?: string;
  status?: string;
  sourceRevisions?: ContextReadData;
}

export interface FetchEvidenceResult {
  items: readonly (ContextMemoryEvidence | ContextCardEvidence)[];
  snapshot: string;
}

export type ContextCompactRef = {
  ns: number;
  id: string;
  rev: Revision;
  f: string;
} & ({ type: "memory"; bodyRev?: never } | { type: "card"; bodyRev: Revision });

export type ContextAssemblySource = {
  index: number;
  date?: string;
  dates?: readonly string[];
  memory?: ContextCompactRef;
} & ({ role: Role; excerpt: string } | { role: Role; sameAsBody: true } |
  { sameAs: { item: number; source: number } } | { role: Role });

export interface ContextAssemblyRawExcerpt {
  ref: { ns: number; type: "raw"; conversationId: string; messageId: string };
  role: Role;
  occurredAt?: string;
  date?: string;
  start?: number;
  end?: number;
}

export type ContextRawCoverage = "included" | "partial" | "unavailable" | "unsupported_store" | "lexical_unsupported";

export type ContextAssemblyItem = {
  ref: ContextCompactRef;
  rank: number;
  date?: string;
  body: string;
  metadata?: ContextReadFields;
  sources: readonly ContextAssemblySource[];
  sourceAccess?: "unavailable-for-noncurrent-memory" | "unsupported";
  sourcesComplete?: false;
  evidence?: readonly (ContextAssemblyRawExcerpt & ({ body: string } | { sameAsBody: true }))[];
} | (ContextAssemblyRawExcerpt & { layer: "Raw"; body: string });

export type ContextCompactAssemblyItem = { date: string | null; body: string; ref?: string; excerpt?: "Card excerpt." };

export type ContextLedgerDigest = {
  body: string;
  sources: readonly { index: number; role: "user"; memory: ContextCompactRef & { type: "memory" } }[];
};

export interface ContextAssemblyValue<Item extends ContextAssemblyItem | ContextCompactAssemblyItem = ContextAssemblyItem> {
  framing: string;
  /** Computed evidence rendered before the ranked items. Source refs are attribution. */
  ledgerDigest?: ContextLedgerDigest;
  items: readonly Item[];
  omissions?: "Some items were omitted.";
}

export type ContextLedgerErrorStage = "terms" | "scan" | "evidence" | "seal" | "snapshot";

/** Content-free counters for optional ledger work. Absent when none were recorded. */
export interface ContextLedgerDiagnostics {
  ledger_digest_trimmed?: number;
  digest_line_too_large?: number;
  ledger_digest_empty?: number;
  ledger_digest_omitted?: number;
  ledger_digest_error?: Partial<Record<ContextLedgerErrorStage, number>>;
}

export interface ContextAssemblyItemDetails {
  ref: ContextReadRef;
  /** Candidate rank when the compact reader opts in to item ranks. */
  rank?: number;
  metadata: ContextMemoryMetadata | ContextReadFields;
  body?: { tokens: number };
  sourceAccess?: "available" | "unavailable-for-noncurrent-memory" | "unsupported";
  sourcesComplete?: boolean;
  fence?: string;
  f?: string;
  sources?: readonly ({
    index: number;
    kind: "sameAsBody" | "concrete";
    tokens: number;
  } | { index: number; kind: "sameAs"; item: number; source: number })[];
}

export interface ContextCompactV2CardDetails {
  ref: ContextCardRef;
  linkedFrom: ContextMemoryRef;
  /** Rank of the linking memory when the reader opts in to item ranks. */
  rank?: number;
  excerpted: boolean;
  body: { tokens: number };
  fence: string;
  sources: readonly [];
}

export type ContextCompactV2ItemDetails = ContextAssemblyItemDetails | ContextCompactV2CardDetails;

export interface ContextAssemblyDiagnostics<ItemDetails extends ContextCompactV2ItemDetails = ContextAssemblyItemDetails> {
  version: "context-read-v1";
  policy: { id: ContextAssemblyPolicy };
  representation: ContextAssemblyRepresentation | ContextCompactRepresentation;
  counter: { id: "tiktoken-o200k_base" };
  items: readonly ItemDetails[];
  budget: { maxTokens: number; maxItems: number; used: number };
  omitted: { items: number; bodies: number; sources: number; unavailable: number; oversized: number };
  dedup: { sources: number; body: number };
  stops: { budget: boolean; items: boolean; deadline: boolean };
  trace: { timings: { assemblyMs: number }; counterCalls: number };
  coverage: { raw: ContextRawCoverage };
  candidates: ContextCandidateDiagnostics & {
    count: number;
    /** Channel ranks in candidate ranking order when the semantic channel is ready. */
    ranks?: readonly { lexical: number | null; semantic: number | null }[];
  };
  ledger?: ContextLedgerDiagnostics;
}

export interface ReadContextResult<Item extends ContextAssemblyItem | ContextCompactAssemblyItem = ContextAssemblyItem,
  ItemDetails extends ContextCompactV2ItemDetails = ContextAssemblyItemDetails> {
  assembly: ContextAssemblyValue<Item>;
  diagnostics: ContextAssemblyDiagnostics<ItemDetails>;
  snapshot: string | null;
}

export type ContextReadErrorCode = ErrorCode;
export interface ContextReadError extends Error {
  code: ContextReadErrorCode;
  /** Can be true for `index_unavailable` while a published memory index is being replaced, overriding the code's false default. */
  retryable: boolean;
  /** Candidate diagnostics for a refused find or context read. */
  diagnostics?: ContextCandidateDiagnostics;
}

/** Host-injected, synchronous tokenizer for the exact formatted Context Read block. */
export interface ContextReadTokenCounter {
  /** With true, count always returns the same non-negative integer for identical text, and both
   * count and the optional compactBlockParts are pure and never fail. compactBlockParts must then be
   * exact for any text, not only formatted blocks. Skipping or repeating calls has no observable
   * effect, so a read may reuse counts and stop counting early. */
  repeatable?: true;
  count(text: string): number;
  /** Exact boundaries for the paired compact formatter. Counting the parts must sum to counting the block. */
  compactBlockParts?(text: string): Iterable<string>;
}

export interface ContextReadFormatRef {
  readonly id: string;
  readonly scope: Readonly<Scope>;
}

/** Pure synchronous formatter for the exact block the host delivers.
 * Render an included ledger digest before the ranked items.
 * For compact representations, refs align with items in every trial and final format call. */
export type ContextReadBlockFormatter = {
  format(value: ContextAssemblyValue<ContextAssemblyItem | ContextCompactAssemblyItem>,
    refs?: readonly ContextReadFormatRef[]): string;
}["format"];

/** Context Read and inspect share this store identity and key, independent of model and fingerprint keys. */
export interface ReadTokenIdentity {
  storeId: string;
  /** Raw HMAC-SHA256 bytes or an HMAC-SHA256 CryptoKey with sign and verify usages. */
  cursorKey: Uint8Array | CryptoKey;
}

interface ReadIdentityPort {
  identity(tx: Tx): Promise<ReadTokenIdentity>;
  /** The same immutable identity, available without storage I/O to authenticate a Find cursor before embedding. */
  identityForFind?(): Promise<ReadTokenIdentity>;
}

export interface ContextIndexObservation {
  /** Binding for the observed publications and their canonical and suppression fences. */
  indexState: string;
  ready: boolean;
  /** @internal The current fence has an unpublished replacement for a previously published memory index. */
  memoryReplacementInProgress?: boolean;
  /** Lexical can run, with counts and hits omitted for the rebuilding document card projection. */
  cardPending?: true;
  /** Null means unknown, not zero. */
  byType: Partial<Record<ContextReadType, { eligible: number | null; indexed: number | null }>>;
  maintenance: ContextReadMaintenance;
}

export type ContextEvidenceRow = {
  type: "memory";
  ref: ContextMemoryRef;
  metadata: ContextMemoryMetadata;
  text: string;
  qualification: ContextReadFields | null;
  attribution: ContextMemoryEvidence["provenance"]["attribution"];
  sourceAccess: ContextMemoryEvidence["provenance"]["sourceAccess"];
  receipts: readonly (InspectReceipt & {
    sourceTimesMs?: readonly number[];
    rawTurns?: readonly ContextRawRef[];
  })[];
  receiptCoverage: ContextReceiptCoverage;
} | {
  type: "card";
  item: ContextCardEvidence;
  lineageStamp: readonly [bodyRevision: Revision, provenanceRevision: Revision, bodyDigest: string, provenanceDigest: string] | null;
};

export interface ContextRawRef {
  scope: Scope;
  conversationId: string;
  messageId: string;
}

export interface ContextRawTurn extends ContextRawRef {
  role: Role;
  occurredAtMs: number | null;
  ranges: readonly { start: number; text: string }[];
  /** Adapter witness for the exact visible slot and ranges. */
  witness: string;
}

export interface ContextRawReadStore {
  search(tx: Tx, readSet: ContextReadSet, query: string, options: CallOptions & {
    limit: number;
    lexicalOnly: boolean;
  }): Promise<{ turns: readonly ContextRawTurn[]; coverage: ContextRawCoverage }>;
  /** Whether the read set holds any saved message, without reading text. Without it, callers search. */
  hasMessages?(tx: Tx, readSet: ContextReadSet): Promise<boolean>;
  /** Whether no memory of this owner was ever forgotten or corrected. The suppression epoch cannot tell, because an upgrade
   * from the previous engine starts it at a number that also counted saves. */
  nothingForgotten?(tx: Tx, owner: OwnerId): Promise<boolean>;
  revalidate(tx: Tx, readSet: ContextReadSet, turns: readonly ContextRawTurn[]): Promise<boolean>;
}

/** Optional adapter port for bounded index observations and qualified evidence. */
export interface ContextReadStore extends ReadIdentityPort {
  readonly maintenanceAvailable: boolean;
  /** Run ahead of the read transaction. Returns actual content-free work metrics. */
  prepareLexical?(readSet: ContextReadSet, selection: ContextReadSelection, options: CallOptions): Promise<Counters>;
  observeIndex(tx: Tx, readSet: ContextReadSet, selection: ContextReadSelection, options?: CallOptions): Promise<ContextIndexObservation>;
  lexical(tx: Tx, readSet: ContextReadSet, selection: ContextReadSelection, query: string, depth: number,
    options: CallOptions): Promise<{
      rows: readonly { ref: ContextReadRef; score: number }[];
      matched: number | null;
      /** Mixed reads may retain the memory horizon for a late card visibility timeout. */
      memoryRows?: readonly { ref: ContextReadRef; score: number }[];
      cardTimedOut?: boolean;
    }>;
  /** Namespace generations in read-set order. Coverage of Card state is required when requested. */
  snapshotState(tx: Tx, readSet: ContextReadSet, types: readonly ContextReadType[]): Promise<
    readonly { memory: number; card?: number; lineage?: string }[]
  >;
  /** One slot per ref. Null means missing or denied. Visible rows carry their actual revisions.
   * Withhold unsafe receipts and any qualification they anchor inside this read transaction. */
  evidence(tx: Tx, readSet: ContextReadSet, refs: readonly ContextReadRef[],
    intent: ContextReadIntent): Promise<readonly (ContextEvidenceRow | null)[]>;
  /** Complete Raw projection for an amendment quote verified against its source turn in this read snapshot. */
  documentCardAmendmentSource?(tx: Tx, readSet: ContextReadSet, scope: Scope,
    amendment: Pick<DocumentCardAmendment, "sourceMessage" | "quote">): Promise<
    Pick<Parameters<typeof documentCardAmendmentVisible>[0], "source" | "sourceIdentity"> | null
  >;
  /**
   * Optional card vectors for the semantic channel, read in this read snapshot.
   * Eligible cards are the read set's cards that pass the lexical card channel's
   * visibility verdict and capture's all-origin embedding payload screen.
   * Payload withholding affects eligibility only in the vector channel. A usable vector was
   * stored for `model` at the current card search text version and at the card's current
   * content hash, with the query's dimension count; any other stored vector is ignored.
   * Rows carry the card's qualified ref at its current revision and body revision, ordered
   * by distance ascending, then updatedAtUs descending, then id descending by UTF-8 bytes,
   * then in the order of the read set's namespaces as Core sends them (null, then a project),
   * at most `depth` rows. `complete` is true only when every eligible card has a usable vector
   * and the lookup was not stopped. Core uses the rows only then.
   * `rankFirst` is a hint to rank the cards before checking their visibility. A lookup that is
   * not stopped gives the same `complete` with and without it, and the same rows in the same
   * order when `complete` is true. With the hint, an adapter may return no rows for an
   * incomplete result, and its counts may cover only the cards it looked at.
   */
  cardVector?(tx: Tx, readSet: ContextReadSet, query: Float32Array, model: string, depth: number,
    options: CallOptions & { rankFirst?: boolean }): Promise<{
      rows: readonly { ref: ContextCardRef; distance: number }[];
      coverage: { eligible: number; embedded: number; complete: boolean };
    }>;
  /** True only in a read snapshot with at least one eligible memory and usable vectors
   * for the target on every eligible memory, within the vector channel's coverage bounds.
   * Use the same eligibility and vector usability rules as the memory vector channel.
   * Return false when stopped. Missing targets refuse. */
  memoryVectorsStoredForTarget?(tx: Tx, readSet: ContextReadSet, options: CallOptions & {
    target: { model: string; dimensions: number };
    depth: number;
  }): Promise<boolean>;
  /** Whether this snapshot holds a vector for an active card in the read set, for any model and dimension,
   * at the current card search text version and the card's current content hash.
   * Core uses this local existence check before a card-only query embedding.
   * With a target, prove that at least one current vector for that model and
   * dimension is usable, including vector decoding and payload visibility.
   * Honor the call deadline and stop at the first usable vector. */
  cardVectorsStored?(tx: Tx, readSet: ContextReadSet, options: CallOptions & {
    target?: { model: string; dimensions: number };
  }): Promise<boolean>;
  /** Target proof for the local v2 card channel and for query dispatch without a qualifying memory vector.
   * True only in a live read snapshot with at least one eligible card and a usable vector for the target on every eligible card.
   * Use the same eligibility and vector usability rules as `cardVector`.
   * Return false when stopped. Missing targets refuse. */
  cardVectorsStoredForTarget?(tx: Tx, readSet: ContextReadSet, options: CallOptions & {
    target: { model: string; dimensions: number };
  }): Promise<boolean>;
  readonly raw?: ContextRawReadStore;
}

export type InspectReceiptAnchor = { row: number } | { createdAtMs: number; createdAtUs?: SortKeyUs; id: string };

/** Optional adapter port for inspect-only ordering, counts and receipt paging. */
export interface InspectStore extends ReadIdentityPort {
  /** Returns up to limit + 1 visible rows, in updated time descending and ID ascending order. */
  list(tx: Tx, scope: Scope, page: {
    states: readonly InspectState[];
    limit: number;
    after?: { updatedAtUs: SortKeyUs; id: string };
    expectedEpoch?: number;
  }): Promise<{ epoch: number; rows: readonly (InspectMemoryMetadata & { updatedAtUs: SortKeyUs })[] }>;
  /** Returns up to limit visible receipts in ascending creation time and ID order.
   * A changed epoch or lost receipt anchor throws cursor_stale.
   */
  item(tx: Tx, scope: Scope, memoryId: string, page: {
    limit: number;
    after?: InspectReceiptAnchor;
    expectedEpoch?: number;
    includeQualification: boolean;
  }): Promise<{ epoch: number; item: InspectItemEvidence | null; nextAnchor: InspectReceiptAnchor | null }>;
}

/** Proposed optional registration flags. Omitted flags are false on older adapters. */
export interface ReadContractCapabilities {
  readonly contextRead?: boolean;
  readonly inspect?: boolean;
  readonly contextRawRead?: boolean;
}

export interface ReceiptRoleStore {
  /** Distinct visible receipt roles for each current memory, keyed by its first input position.
   * A visible memory without visible receipts has an empty array. All other refs are omitted. */
  roles(tx: Tx, selection: RetrievalScope, refs: readonly ItemRef[]): Promise<ReadonlyMap<number, readonly Role[]>>;
  /** The same visible roles and positions as roles(), plus the latest finite source time, if any. */
  statements(tx: Tx, selection: RetrievalScope, refs: readonly ItemRef[]):
    Promise<ReadonlyMap<number, { roles: readonly Role[]; latestAtMs: number | null }>>;
}

export interface ReadContractStorage<Card extends StoredDocumentCardRecord = StoredDocumentCardRecord> extends StorageAdapter<Card> {
  readonly capabilities: StorageAdapter<Card>["capabilities"] & ReadContractCapabilities;
  readonly contextRead?: ContextReadStore;
  readonly inspect?: InspectStore;
}


/** The host supplies the source identity. Core uses the event or message ID as Receipt.messageId. */
type ExplicitWriteReceipt = Pick<Receipt, "client" | "sessionId" | "occurredAtMs" | "excerpt"> &
  { role: "user" } &
  ({ messageId: string; eventId?: never } | { eventId: string; messageId?: never });

export interface SaveOptions {
  hostRequest?: import("./host-write-hooks.d.ts").HostSaveRequest;
  receipt?: ExplicitWriteReceipt;
  /** Requires proceduralTags. Offsets refer to the explicit receipt excerpt. */
  procedural?: { anchors: readonly { receiptIndex: 0; start: number; end: number }[] };
  relations?: {
    replaces?: { id: string; expectedRevision: Revision };
    contradicts?: readonly { id: string; expectedRevision: Revision }[];
  };
}

interface CorrectOptions {
  kind?: MemoryKind;
  receipt?: ExplicitWriteReceipt;
}

type ForgetResult =
  { status: "forgotten"; removedSimilar: number; indexRevision?: number } |
  { status: "not_found"; indexRevision?: number };

/**
 * The facade used by the MCP host, plugin, web client and the hosted service.
 * On write results, indexRevision reflects changes committed by that run. Older implementations may omit it.
 */
export interface MemoryService {
  findCandidates?(readSet: ContextReadSet, input: FindCandidatesInput, options?: CallOptions): Promise<FindCandidatesResult>;
  fetchEvidence?(readSet: ContextReadSet, input: FetchEvidenceInput, options?: CallOptions): Promise<FetchEvidenceResult>;
  fetchEvidence?(readSet: ContextReadSet, input: FetchCardPageInput, options?: CallOptions): Promise<FetchCardPageResult>;
  readContext?(readSet: ContextReadSet, input: ReadCompactContextInput, options?: CallOptions): Promise<ReadContextResult<ContextCompactAssemblyItem>>;
  readContext?(readSet: ContextReadSet, input: ReadCompactContextV2Input, options?: CallOptions):
    Promise<ReadContextResult<ContextCompactAssemblyItem, ContextCompactV2ItemDetails>>;
  readContext?(readSet: ContextReadSet, input: ReadContextInput, options?: CallOptions): Promise<ReadContextResult>;
  inspect?(scope: Scope, input: InspectListInput | InspectItemInput, options?: CallOptions): Promise<InspectListResult | InspectItemResult>;
  /**
   * Pass one signal to `enqueueCapture` and `runCapture` to limit a whole save. An abort answers `model_cancelled`
   * and stores no memory or Raw. A transaction that has passed its last check is awaited and reported as it ended.
   * After an `AbortSignal.timeout` the capture can be run again. Any other abort reason closes a claimed capture.
   */
  enqueueCapture(scope: Scope, capture: { client: string; sessionId: string; eventId: string; messages: CaptureMessage[] },
    options?: { signal?: AbortSignal }): Promise<{ status: "accepted" | "duplicate" | "paused" | "blocked" }>;
  /** Procedural and relation options require their corresponding storage ports. */
  save(scope: Scope, text: string, source: SourceRef, kind?: MemoryKind, options?: SaveOptions): Promise<
    { status: "saved" | "duplicate"; item: MemoryRow; indexRevision?: number;
      relations?: { replaced: string | null; contradicts: string[] } } |
    { status: "suppressed" | "paused" | "invalid" | "not_found"; indexRevision?: number }
  >;
  correct(scope: Scope, id: string, expectedRevision: Revision, text: string, source: SourceRef, options?: CorrectOptions): Promise<
    { status: "saved" | "unchanged"; item: MemoryRow; indexRevision?: number } |
    { status: "suppressed" | "paused" | "not_found" | "conflict" | "invalid"; indexRevision?: number }
  >;
  restore(scope: Scope, id: string, expectedRevision: Revision, source: SourceRef): Promise<
    { status: "restored" | "unchanged"; item: MemoryRow; indexRevision?: number } |
    { status: "suppressed" | "not_found" | "conflict" | "paused" | "invalid"; indexRevision?: number }
  >;
  /** The optional guard compares the memory row revision. */
  forget(scope: Scope, id: string, source: SourceRef, options: { expectedRevision?: Revision }): Promise<
    ForgetResult | { status: "conflict"; indexRevision?: number }
  >;
  forget(scope: Scope, id: string, source: SourceRef): Promise<ForgetResult>;
  recall(scope: Scope, query: string, options: { limit: number; cursor: string | null; mode: "search" | "plugin" }): Promise<{ items: MemoryRow[]; nextCursor: string | null; scores?: number[] }>;
  /** A null query leaves the card and raw layers empty. */
  find(scope: Scope, query: null, options: FindOptions): Promise<Omit<FindResult, "cards" | "raw"> & { cards: []; raw: [] }>;
  find(scope: Scope, query: string | null, options: FindOptions & {
    kinds: ("memory" | "raw")[]; cursors?: FindOptions["cursors"] & { card?: never };
  }): Promise<Omit<FindResult, "cards"> & { cards: [] }>;
  find(scope: Scope, query: string | null, options: FindOptions): Promise<FindResult>;
  read(scope: Scope, ref: { type: "memory" | "card"; id: string }): Promise<
    { status: "found"; item: MemoryRow; receipts: Receipt[]; sourceDates: { firstMs: number | null; lastMs: number | null } | null } |
    { status: "not_found" }
  >;
  readCard(scope: Scope, id: string): Promise<CardReadResult>;
  recent(scope: Scope, options: { limit: number; cursor: string | null }): Promise<{ items: MemoryRow[]; nextCursor: string | null }>;
  /** maxTokens ≤ 2000, maxChars ≤ 8000; projectId selects the engine project namespace. */
  sessionStart(scope: Scope, options: { maxTokens: number; maxChars: number; projectId?: string | null }): Promise<SessionContext>;
  captureStatus(scope: Scope, eventId: string, options?: { client?: string }): Promise<{ status: "pending" | "done" | "failed" | "unknown"; code?: string }>;
  pauseState(owner: OwnerId): Promise<{ paused: boolean; generation: number }>;
  setPause(owner: OwnerId, paused: boolean): Promise<{ paused: boolean; generation: number }>;
  /** Paged export of visible memories (download, migration). */
  exportMemories(scope: Scope, page: { cursor: string | null; limit: number }): Promise<{ items: MemoryRow[]; nextCursor: string | null }>;
  /** Paged export of visible raw messages (download, migration). */
  listRawMessages(scope: Scope, page: { cursor: string | null; limit: number }): Promise<{ items: RawSegment[]; nextCursor: string | null }>;
  readRawApplied(scope: Scope, input: { refs: readonly RawAppliedRef[] }): Promise<RawAppliedResult[]>;
  countRawCorrections(scope: Scope, input: { sessions: readonly Omit<RawCorrectionAddress, "messageId">[] }):
    Promise<{ client: string; sessionId: string; corrections: number }[]>;
  exportRawCorrections(scope: Scope, page: { cursor: string | null; limit: number }):
    Promise<{ items: RawCorrectionExportView[]; nextCursor: string | null }>;
  /** Import goes through the FULL capture suppression policy and the pause check. */
  importMemories(scope: Scope, items: readonly ImportMemory[], source: SourceRef): Promise<ImportResult | ({ status: "paused" } & ImportResult)>;
  /** Raw import goes through the full capture suppression (session, window, lineage, text) and pause. */
  importRawMessages(scope: Scope, sessions: readonly ImportRawSession[]): Promise<ImportResult | { status: "paused" }>;
  /** Stop this import's capture queue and drain in-flight captures before calling. */
  undoImport(scope: Scope, input: UndoImportInput): Promise<UndoImportResult>;
  /** Judge relations for a committed memory revision. The host schedules this after save. */
  judgeRelations?(scope: Scope, memory: { id: string; revision: Revision }, options?: CallOptions): Promise<
    { status: "judged"; superseded: string[]; contradicts: string[]; skipped: number; indexRevision?: number } |
    { status: "skipped"; reason: "stale" | "no_candidates" | "incomplete_coverage" } |
    { status: "paused" }
  >;
}

export interface StoreMigrator {
  /** Forward-only; refuses downgrades; SQLite backs up first. */
  upgrade(target: number): Promise<{ from: number; to: number }>;
  version(): Promise<number>;
}
