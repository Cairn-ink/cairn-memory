import type {
  ClockAndHash, ContextReadBlockFormatter, ContextReadStore, ContextReadTokenCounter, DiagnosticEvent,
  HostWriteHooks, CallOptions, ContextReadSet, DocumentCardSession, EmbedderPort, EmbedQuery, FindCandidatesInput, FinishResult, InspectStore,
  LexicalFindCandidatesResult, MemoryService, ModelGate, ModelPort,
  ModelStage, ReadContractStorage, Scope, StoredDocumentCardRecord, TokenCounter,
} from "../ports/index.d.ts";

export type * from "../ports/host-write-hooks.d.ts";
export type { DiagnosticEvent } from "../ports/common.d.ts";
export type {
  ContextAssemblyDiagnostics, ContextAssemblyItem, ContextAssemblyItemDetails, ContextAssemblyPolicy, ContextAssemblyRepresentation,
  ContextAssemblyValue, ContextCandidateDiagnostics, ContextCardEvidence, ContextCompactAssemblyItem,
  ContextCompactRepresentation, ContextCompactV2CardDetails, ContextCompactV2ItemDetails, ContextLedgerDiagnostics, ContextLedgerDigest,
  ContextLedgerErrorStage, ContextMemoryEvidence,
  ContextReadBlockFormatter, ContextReadError, ContextReadErrorCode, ContextReadRef, ContextReadSet, ContextReadTokenCounter,
  FetchEvidenceInput, FetchEvidenceResult, FindCandidatesInput, FindCandidatesResult, LexicalFindCandidatesResult,
  InspectItemInput, InspectItemResult, InspectListInput, InspectListResult, InspectMemoryMetadata,
  InspectReceipt, InspectState, ReadCompactContextInput, ReadCompactContextV2Input, ReadContextInput, ReadContextResult,
} from "../ports/host.d.ts";

export interface MemoryServiceConfig {
  readonly nearDuplicateDistance?: number;
  readonly lexicalWeight?: number;
  readonly vectorWeight?: number;
  readonly leaseMs?: number;
  /** Relative stage deadlines in milliseconds. */
  readonly deadlines?: Readonly<Partial<Record<ModelStage, number>>>;
  readonly rowShingles?: boolean;
  /** Hosts that never show receipts can set this to false to omit receipts and source dates from read. Defaults to true. */
  readonly readReceipts?: boolean;
  /** Opt in to capture-time cards and, separately, post-commit amendments. Requires documentCards storage. */
  readonly documentCards?: { readonly enabled: boolean; readonly amendments?: boolean };
  /** Opt in to quantity extraction and persistence. Requires quantityLedger storage and a model. */
  readonly quantityLedger?: {
    readonly enabled: boolean;
    /** Include calendar comparisons for “this week” and “this month” when the ledger is enabled. */
    readonly calendarReading?: boolean;
  };
  /**
   * Addendum 26. Opt in to provider-free capture that stores admitted conversation text in Raw only:
   * no provider call, no extraction, no memories. Valid only without a model; registration with a
   * model throws invalid_input. Capture still requires rawArchive storage and capture.admit.
   * With documentCards enabled, the existing keyless card path runs instead.
   *
   * Addendum 27. `onModelFailure: true` is valid only with a model (without one, registration throws
   * invalid_input). When model-backed capture fails with a model-stage code, the event finishes on the
   * Addendum 26 Raw-only path instead of being abandoned: no memories, admitted text archived, result
   * `done` carrying the failure code. Unset or false keeps model-backed capture byte-identical.
   */
  readonly rawCapture?: { readonly enabled?: boolean; readonly onModelFailure?: boolean };
  /** Addendum 28. Opt in to suppression windows when forgetting or correcting a session-less explicit memory. */
  readonly explicitWindowFence?: { readonly enabled: boolean };
}

export interface FindTimingLayer {
  status: "searched" | "skipped" | "unavailable";
  ms: number;
  tx: number;
}

export interface FindTimingRecord {
  version: 1;
  totalMs: number;
  gateMs: number;
  embedMs: number | null;
  memory: FindTimingLayer;
  raw: FindTimingLayer;
  card: FindTimingLayer;
  delivery: { ms: number; tx: number };
  paging: boolean;
}

export interface MemoryServiceDeps {
  readonly storage: ReadContractStorage<StoredDocumentCardRecord>;
  readonly hostWriteHooks?: HostWriteHooks;
  readonly model: ModelPort | null;
  readonly embedder: EmbedderPort | null;
  readonly gate: ModelGate;
  readonly clock: ClockAndHash;
  readonly tokens: TokenCounter;
  readonly embedQuery?: EmbedQuery;
  readonly config: MemoryServiceConfig;
  /** Input bound for trusted hosts that size messages before redaction. */
  readonly captureMessageMaxUnits?: number;
  /**
   * Resolve the card ID's session component when storage uses a non-plain canonical session key.
   * Required when card capture is enabled and storage exposes a hashSessionKey function.
   */
  readonly documentCardSessionKey?: (session: DocumentCardSession) => string | null;
  readonly contextReadCounter?: ContextReadTokenCounter;
  readonly contextReadFormat?: ContextReadBlockFormatter;
  /** Installed local mixed Context Read can attach cards ranked by the question and picked by receipt session. */
  readonly contextReadLinkedCards?: "session";
  /** Render fitted compact items by date (default) or candidate rank. */
  readonly contextReadOrder?: "date" | "rank";
  /** The local engine passes "whole" by default. Direct library callers get excerpts. */
  readonly documentCardBody?: "excerpt" | "whole";
  /** Capture emits extract/core_finish/candidate_withheld once per core-filtered candidate after commit.
   * It emits capture/core_validation/capture_message_oversize once per omitted message on acceptance.
   * It emits extract/core_validation/ungrounded_extraction_quantity once per ungrounded ledger record. */
  readonly diagnostics?: (e: DiagnosticEvent) => void;
  /** Content-free timings arrive on a later task after find settles. Observer errors are ignored.
   * A request-scoped host that logs afterwards should keep the request alive using its own wait mechanism. */
  readonly findTiming?: (record: FindTimingRecord) => void;
}

export interface CaptureRunner {
  /** Idempotent per eventId. */
  runCapture(
    scope: Scope,
    capture: { client: string; sessionId: string; eventId: string },
    options?: { signal?: AbortSignal; document?: boolean; retryableTimeout?: boolean; archiveMessageIds?: readonly string[] },
  ): Promise<{ status: "done" | "duplicate" | "processing" | "paused" | "failed"; code?: string; result?: FinishResult }>;
}

type LexicalFindCandidates = (set: ContextReadSet, input: FindCandidatesInput, options?: CallOptions) => Promise<LexicalFindCandidatesResult>;

/** The Addendum 17 read entries for the explicit keyless-local composition. */
export type ContextReadMemoryService = Required<Pick<MemoryService, "fetchEvidence" | "readContext" | "inspect">> & {
  findCandidates: LexicalFindCandidates;
};

export interface KeylessMemoryServiceDeps extends Pick<MemoryServiceDeps,
  "clock" | "diagnostics" | "contextReadCounter" | "contextReadFormat"> {
  readonly profile: "keyless-local";
  readonly storage: Pick<ReadContractStorage, "capabilities" | "uow" | "fence" | "contextRead" | "inspect"> & {
    readonly capabilities: { readonly contextRead: true; readonly inspect: true };
    readonly contextRead: ContextReadStore;
    readonly inspect: InspectStore;
  };
  readonly config?: MemoryServiceConfig;
}

export interface KeylessInspectServiceDeps extends Pick<MemoryServiceDeps, "clock"> {
  readonly profile: "keyless-local";
  readonly storage: Pick<MemoryServiceDeps["storage"], "capabilities" | "uow" | "inspect">;
}

export type InspectMemoryService = Required<Pick<MemoryService, "inspect">>;
export type MemoryServiceRegistrationDeps = Omit<MemoryServiceDeps, "model" | "embedder">
  & Partial<Pick<MemoryServiceDeps, "embedder">> & {
    /**
     * Registration requires a model when storage.capabilities.fingerprintKey is true.
     * Model-backed capture requires a model. Opted-in keyless document cards can finish without extraction.
     * Opted-in Raw-only capture (config.rawCapture, Addendum 26) archives Raw without extraction.
     */
    readonly model?: MemoryServiceDeps["model"] | undefined;
  };

export function createMemoryService(deps: KeylessMemoryServiceDeps): ContextReadMemoryService;
export function createMemoryService(deps: KeylessInspectServiceDeps): InspectMemoryService;
export function createMemoryService(deps: MemoryServiceRegistrationDeps & { readonly embedQuery?: undefined }):
  Omit<MemoryService, "findCandidates"> & CaptureRunner & InspectMemoryService & { findCandidates?: LexicalFindCandidates };
export function createMemoryService(deps: MemoryServiceRegistrationDeps): MemoryService & CaptureRunner & InspectMemoryService;
