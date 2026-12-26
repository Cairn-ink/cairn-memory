import type { CoreError, FactMatchIncoming, FactMatchPolicy, FingerprintKey, FingerprintKeyProvider, StoredFact, Tx, UnitOfWork, UnitOfWorkOptions } from "../../core/src/index.mjs";
import type { SourceRef } from "../../core/src/ports/common.d.ts";
import type {
  ConflictEdgeStore, ContextAssemblyValue, ContextCompactAssemblyItem, ContextReadFormatRef, ContextReadStore, DuplicateQuery,
  HostedTopicReads, HydrateItems, InsertRow, LexicalCandidates, ListRawMessages,
  ListRecent, MemoryRow, MemoryService, MemoryStore, PauseStore, RawCandidates, RawSegment, ReadSnapshot, Receipt, ReceiptRoleStore, Scope, SupersessionStore,
  SuppressionStore, VectorCandidates, VisibilityFence,
} from "../../core/src/ports/index.d.ts";
import type { SuppressionFact, TextDigest } from "../../core/src/suppression-fact.mjs";
import type { CaptureOptions } from "./capture.mjs";
import type { Connection, ConnectionSource, QueryResult } from "./driver.mjs";

export type { Connection, ConnectionSource, QueryResult } from "./driver.mjs";
export { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";
export function createPostgresFingerprintKeyProvider(secret?: string | null, options?: {
  uow?: UnitOfWork;
  stagedSecrets?: readonly string[];
}): Required<FingerprintKeyProvider> & { publish(owner: string, keyId: string): Promise<void> };

export interface PostgresRunOptions extends UnitOfWorkOptions {
  /** Transaction-local lock wait limit in whole milliseconds, from 1 through 5000. */
  lockTimeoutMs?: number;
}
export interface PostgresUnitOfWork extends UnitOfWork {
  run<T>(owner: Tx["owner"], options: PostgresRunOptions, fn: (tx: Tx) => Promise<T>): Promise<T>;
}
export function createPostgresUnitOfWork(source: ConnectionSource): PostgresUnitOfWork;
export function query(tx: Tx, text: string, values?: unknown[]): Promise<QueryResult>;
export function requireEmbedding(row: InsertRow): NonNullable<InsertRow["embedding"]>;
type StoredSourceKind = Exclude<SourceRef["kind"], "capture">;
export function storedSourceKind(kind: SourceRef["kind"]): StoredSourceKind;
export function readSourceKind(kind: StoredSourceKind): SourceRef["kind"];

interface MigrationBase {
  id: string;
  sql: string;
}

/** Runs one read-only SELECT or WITH statement on the migration connection and returns its rows. */
export type MigrationQuery = (text: string, params?: unknown[]) => Promise<QueryResult["rows"]>;

export type Migration = MigrationBase & (
  | { concurrent: false; adopt?: (query: MigrationQuery) => Promise<boolean> }
  | { concurrent: true; index: { name: string; table: string; definition: string } }
);

export interface ApplyMigrationsOptions {
  /** Timeout in milliseconds for a concurrent index build and its inspection. Defaults to 30000. */
  concurrentStatementTimeoutMs?: number;
}

export type MigrationError = CoreError & { readonly migrationId: string };

/** Rejects with a MigrationError when an individual migration fails. */
export function applyMigrations(
  source: ConnectionSource,
  migrations: readonly Migration[],
  options?: ApplyMigrationsOptions,
): Promise<void>;
export { certifyPostgresLegacyTopicTitles } from "./certify-legacy-topic-titles.mjs";
export function canonicalDigests(digests: readonly TextDigest[]): TextDigest[];
/** Snapshot and validate a suppression fact before computing its storage slot. */
export function factSlot(fact: SuppressionFact): string;
export type LegacySuppressionRow = {
  origin: "forget" | "correct" | "backfill" | "edit" | null;
  created_at_us: string;
} & (
  | { kind: "text"; text_hash: string; text_hmac: string | null; key_id: string | null;
      redaction_version: number; embedding: string; shingles: string[] | null }
  | { kind: "session"; client: string; session_id: string; subject_kind?: string | null }
  | { kind: "window"; client: string | null; start_ms: number | string; end_ms: number | string }
);
/** Convert a legacy suppression projection into the same fact used by the live read union. */
export function legacySuppressionToFact(row: LegacySuppressionRow, owner: string): SuppressionFact;
/** Merge identical evidence at the latest cutoff. Return the legacy row IDs for conflicting slots
 * and for session rows that one forgotten memory wrote, which have no core fact form. */
export function legacySuppressionsToFacts(
  rows: readonly (LegacySuppressionRow & { id: string })[], owner: string,
): { facts: SuppressionFact[]; uncopyable: string[] };
type SessionHashOptions = Pick<FactMatchPolicy, "hashSessionKey">;
export function createPostgresSuppressionStore(
  options?: SessionHashOptions & Pick<FactMatchPolicy, "vectorSuppression"> &
    Pick<import("./raw-visibility.mjs").RawReadOptions, "fingerprintKeys"> &
    Pick<import("./raw-options.mjs").RawOptions, "keepSiblingMemories" | "wholeDocuments"> & {
      /** A memory that somebody asked to save this many milliseconds before a forget, or fewer, counts as saved after it.
       * The forget then hides it only when it is the same text. Default: 0. */
      explicitSaveGraceMs?: number;
      textMarks?: boolean;
      sessionRefs?: "plain" | "hashed";
      allowNonNullNamespace?: boolean;
      lineageSecret?: string;
      /** For forgets that follow each other in one transaction. */
      scannedMessages?: ScannedMessages;
    },
): SuppressionStore;
export type ScannedMessages = import("./raw-text-fingerprints.mjs").ScannedMessages;
/** Remembers which stored messages are about something else than the texts of these memories, which one transaction forgets one
 * after another. Pass it to the suppression store of every one of these forgets: then all of them together read those messages
 * once. Between two forgets it holds no text of a message. Without it, or for another text, a forget reads them once by itself.
 * Do not use it in another transaction. A message can be corrected in between. */
export function createScannedMessages(texts: readonly string[]): ScannedMessages;
export { createPostgresCapturePorts, type CaptureOptions } from "./capture.mjs";
export { reconcilePostgresForgottenSources } from "./reconcile-forgotten-sources.mjs";
export { reviewPostgresForgottenSources } from "./review-forgotten-sources.mjs";
export { createPostgresRawPorts } from "./raw.mjs";
export type { RawOptions } from "./raw-options.mjs";

/** The check for similar memories reads all rows of an owner who has up to `maxOwnRows` of them (2,000 by default). For others it
 * goes through the shared vector index. */
export function createPostgresMemoryStore(
  options?: SessionHashOptions & Pick<import("./raw-options.mjs").RawOptions, "purgeCards">
    & { textMarks?: boolean; nearDuplicate?: boolean; allowNonNullNamespace?: boolean; maxOwnRows?: number },
): MemoryStore;
/** Use one deployment ID and an independent HMAC-SHA256 key of at least 32 bytes across replicas. */
export function createPostgresContextReadStore(config: { textMarks?: boolean; storeId: string; cursorKey: Uint8Array; monotonicMs?: () => number } & SessionHashOptions & Partial<Pick<RawReadOptions, "lineageSecret" | "fingerprintKeys" | "wholeDocuments">>): ContextReadStore;
export interface HostedContextReadInput {
  query: string;
  maxItems: number;
  maxTokens: number;
  /** Accepted and ignored in v1. Reads are personal. */
  projectId?: string;
  /** Accepted and ignored in v1. */
  sessionIdHash?: string;
}
export interface HostedCompactMemory {
  id: string;
  text: string;
  /** UTC calendar date, or null when undated. */
  date: string | null;
  scope: "personal";
}
export interface HostedContextReadResult {
  memories: HostedCompactMemory[];
  mode: "semantic" | "lexical";
  degraded?: "semantic_unavailable";
  /** Follows the filled-horizon convention: a capped scan that fills the horizon reports "complete". */
  internal: { coverage: "partial" | "complete" };
}
export type HostedContextRead = (owner: string, input: HostedContextReadInput,
  options?: { signal?: AbortSignal }) => Promise<HostedContextReadResult>;
/** Bind the registered service configured with the hosted formatter and an o200k_base counter.
 * A read timeout or caller abort returns `index_unavailable` (HTTP 503 in the route) with no memories.
 * If query embedding is unavailable or slow, the read delivers lexical memories with
 * `mode: "lexical"` and `degraded: "semantic_unavailable"`.
 */
export function createHostedContextRead(service: Pick<MemoryService, "readContext">): HostedContextRead;
/** Format the compact hook lines for token metering. */
export function formatHostedCompactContext(value: Pick<ContextAssemblyValue<ContextCompactAssemblyItem>, "items">,
  refs?: readonly ContextReadFormatRef[]): string;
export function createPostgresDigestGate(uow: UnitOfWork,
  keyIdsForOwner: (owner: string) => readonly string[] | Promise<readonly string[]>,
): (owner: string) => Promise<{ incompleteRows: number; missingPairs: number }>;
/** Append missing hosted-v1 MACs for one owner's existing rows. Returns the number updated. */
export function backfillPostgresHostedDigests(uow: UnitOfWork, owner: string, options: {
  keyId: string;
  redactionVersion: number;
  macForText: (text: string) => string | Promise<string>;
}): Promise<number>;
export type RawReadOptions = Pick<CaptureOptions, "lineageSecret" | "hashSessionKey" | "wholeDocuments"> & {
  onLineageOverflow?: (sessions: number) => void;
  /** The owner's readable keys, active key first. */
  fingerprintKeys?: (owner: string) => readonly FingerprintKey[] | Promise<readonly FingerprintKey[]>;
  /** For a reader that one job makes for itself. */
  keptFacts?: KeptFacts;
};
/** Create a Raw evidence reader to call with the live query of the current operation.
 * Masked spellings of forgotten text are always hidden. */
export function createRawVisibility(options: RawReadOptions): (query: Connection["query"], owner: string, clients: string[] | null) => Promise<{
  /** JSON-encoded array of withheld session addresses as { client, session_id } records. */
  sessions: string;
  withheldClients: string[];
  /** Exclude withheld clients and session addresses before checking segment content. */
  visibleBatch(segments: readonly RawSegment[]): Promise<RawSegment[]>;
}>;
export {
  createMaskedTextJudgment, type MaskedTextJudgment, type MaskedTextJudgmentOptions,
  type MaskedTextSurface, type MaskedTextVerdict,
} from "./masked-judgment.mjs";

interface MemoryEntry {
  memory: MemoryRow;
  digests: TextDigest[] | null;
  sourceKind: string | undefined;
  createdAtUs: bigint | "-Infinity" | "Infinity" | undefined;
}

type CandidateEntry = Omit<MemoryEntry, "memory"> & {
  memory: Pick<MemoryRow, "id" | "scope" | "textHash" | "revision" | "createdAtMs" | "updatedAtMs" | "updatedAtUs"> & {
    source: Pick<SourceRef, "client" | "sessionId">;
    text: string | undefined;
    embedding: { vector: number[] } | undefined;
  };
};

interface MemoryVisibilityCheck {
  candidateColumns(namespaces: readonly Scope["namespace"][], options?: {
    exact?: boolean;
    distance?: boolean;
    skipEmbedding?: boolean;
    textMarks?: boolean;
  }): string;
  check<T extends MemoryEntry | CandidateEntry>(entries: readonly T[], includeReceipts?: boolean):
    Promise<(T & { evidence: Receipt[]; hidden: boolean })[]>;
}

/** Load fresh suppression facts and their receipt reader using the live query of the current operation. */
export function readVisibility(
  query: Connection["query"], owner: string, hashSessionKey?: FactMatchPolicy["hashSessionKey"],
): Promise<MemoryVisibilityCheck & {
  blocks(scope: Scope, incoming: DuplicateQuery, mode: "hash" | "full", sourceMemory: FactMatchIncoming["sourceMemory"]): boolean;
  blocksSession(scope: Scope, source: Pick<SourceRef, "client" | "sessionId">): boolean;
  selectedFacts(namespaces: readonly Scope["namespace"][]): StoredFact[];
  restrictTo(facts: ReadonlySet<StoredFact>): MemoryVisibilityCheck;
}>;

declare const keptFacts: unique symbol;
/** What an owner forgot, kept for one job. A host cannot read it. */
export interface KeptFacts { readonly [keptFacts]: never }
/**
 * Make one for a job with several transactions, such as sorting a batch, and give it to every check in that job. The
 * forgotten records are then read once. Before each check the database says whether one was added, changed or removed,
 * and then they are read again. Do not keep it after the job: the records of someone who forgot a lot take tens of megabytes.
 */
export function createKeptFacts(): KeptFacts;
/**
 * Which of these stored memories are hidden, for a host that needs only this. The answer is that of `readVisibility`. It
 * costs less: with `keptFacts` the records are read once for a job, and in one read-only snapshot a forgotten vector is
 * read only when a memory is close to it.
 */
export function checkRows(query: Connection["query"], owner: string, entries: readonly MemoryEntry[], options?: {
  hashSessionKey?: FactMatchPolicy["hashSessionKey"]; keptFacts?: KeptFacts;
}): Promise<{ id: string; hidden: boolean }[]>;
/**
 * Read what this owner forgot, and tell for any text whether it says one of these things. It is compared as a stored
 * message is when something is forgotten. A text that cannot be compared counts as saying it.
 */
export function createForgottenTextCheck(query: Connection["query"], owner: string,
  fingerprintKeys: NonNullable<RawReadOptions["fingerprintKeys"]>): Promise<(text: string) => Promise<boolean>>;
/**
 * For a host that admits messages itself: the IDs of the ones that were forgotten. The host must not store them or show them
 * to a model. A message is one of them when it was forgotten in this conversation, or when it is a copy of a message that was
 * forgotten in another conversation of the client: the same ID and the same text. This records the copies as forgotten here too.
 * Call it in the transaction that admits the messages, with the texts that the host signs for its records of the conversation.
 */
export function withholdForgottenMessages(query: Connection["query"], owner: string, session: { client: string; sessionId: string },
  messages: readonly { id: string; role: "user" | "assistant"; content: string }[], lineageSecret: string): Promise<Set<string>>;

/**
 * Read the exact memory row and stored evidence using the live query of the current operation.
 * The public reader supports personal scope (null).
 */
export function selectMemory(query: Connection["query"], owner: string, namespace: null, id: string): Promise<MemoryEntry | null>;

type MemoryReadOptions = SessionHashOptions & { textMarks?: boolean; allowNonNullNamespace?: boolean };
/** An owner with more than `maxOwnVectors` embedded memories (5,000 by default) is searched through the shared vector index. */
export function createPostgresMemoryCandidates(options?: MemoryReadOptions & { maxOwnVectors?: number }): { lexical: LexicalCandidates; vector: VectorCandidates };
export function createPostgresRawReads(options: RawReadOptions): RawCandidates & ListRawMessages;
export function createPostgresMemoryReads(options?: MemoryReadOptions | (MemoryReadOptions & RawReadOptions)): {
  durableSourceDenials: true;
  recent: ListRecent;
  snapshot: ReadSnapshot;
  hydrate: HydrateItems;
  fence: VisibilityFence;
  receiptRoles: ReceiptRoleStore;
};
export function createPostgresPauseStore(): PauseStore;
export function createPostgresSupersessionStore(options?: SessionHashOptions & { allowNonNullNamespace?: boolean }): SupersessionStore;
export function createPostgresConflictEdgeStore(options?: SessionHashOptions & { allowNonNullNamespace?: boolean }): ConflictEdgeStore;
export { createPostgresQuantityLedgerStore } from "./quantity-ledger.mjs";
declare const postgresTopicStore: typeof import("./topics.mjs").createPostgresTopicStore;
export function createPostgresTopicStore(...options: Parameters<typeof postgresTopicStore>):
  ReturnType<typeof postgresTopicStore> & HostedTopicReads;
export { createPostgresHostWriteHookPort } from "./host-write-hooks.mjs";
export type { PostgresHostOperation } from "./host-write-hooks.mjs";
export { createPostgresDocumentCardStore } from "./document-cards.mjs";
export { createPostgresDocumentCardCandidates } from "./document-card-candidates.mjs";
export type { DocumentCardOptions } from "./document-card-visibility.mjs";
export { createPostgresImportStore } from "./undo-import.mjs";
export { createPostgresRawCorrectionStore } from "./raw-corrections.mjs";

export type TextMarkWorkOptions = { owner: string } & (
  /** Absolute wall clock deadline in milliseconds since the Unix epoch. */
  { deadlineMs: number; signal?: never } | { signal: AbortSignal; deadlineMs?: never }
);
export interface TextMarkWorkResult {
  status: "done" | "more" | "busy" | "paused" | "noop";
  /** 0/1 scheduling hint. One means schedule another attempt. */
  remaining: number;
  timing: { elapsedMs: number; steps: number; rowCaps: number[]; maxWriteLockMs: number; maxFailedWriteLockMs: number };
}
/** Failures carry code text_mark_connection (retryable) or text_mark_invalid_data. */
export function advanceTextMarkWork(uow: PostgresUnitOfWork, options: TextMarkWorkOptions): Promise<TextMarkWorkResult>;
export function listTextMarkWorkOwners(uow: PostgresUnitOfWork, options: {
  limit: number; after?: string | null; scanLimit?: number;
}): Promise<{ owners: string[]; next: string | null }>;
