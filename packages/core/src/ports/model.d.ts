import type { CallOptions, MemoryKind, OwnerId, Role } from "./common.d.ts";

export interface ExtractInput {
  messages: ReadonlyArray<{ role: Role; content: string }>;
}

export interface ExtractedCandidate {
  content: string;
  kind: MemoryKind;
  confidence: number;
  /** Indices into ExtractInput.messages. */
  sourceIndices: number[];
}

/** A model request built and sized by core. Prompts live in core; the adapter only sends it. */
export interface ModelRequest {
  system: string;
  input: unknown;
  /** Strict JSON schema for structured output, when the stage uses one. */
  schema?: object;
  /** Structured-output format name sent verbatim (engine convention: `cairn_${method}`). */
  schemaName?: string;
  maxOutputTokens: number;
}

export interface DetectChangesRequest extends ModelRequest {
  input: string;
  schema: object;
  schemaName: string;
  temperature: 0;
  maxOutputTokens: 900;
}

export interface VerifyChangeRequest extends ModelRequest {
  input: string;
  schema: object;
  schemaName: string;
  temperature: 0;
  maxOutputTokens: 400;
}

export interface ModelTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface DetectedChange {
  card_id: string;
  quote: string;
  new_value: string;
}

export interface DetectChangesResponse {
  changes: DetectedChange[];
  /** Optional adapter metadata outside the provider's strict output schema. */
  usage?: ModelTokenUsage;
}

export interface VerifyChangeResponse {
  applies: boolean;
  line: string;
  /** Optional adapter metadata outside the provider's strict output schema. */
  usage?: ModelTokenUsage;
}

export type ModelStage = "extract" | "qualify" | "reconcile" | "classify" | "rationale" | "regroup";

export interface ModelDispatchOptions extends CallOptions {
  /** Regroup transport fence. Wrap each outbound request after its final authorization. */
  startSend?: <T>(send: () => Promise<T>) => Promise<T>;
}

/**
 * One model adapter for both stores (packages/model-openai). Core owns the prompts, the per-stage
 * schemas and any output mapping; it builds, sizes (countTokens(JSON.stringify({system, input,
 * maxOutputTokens})), the engine's sizing text) and validates. The adapter sends the request
 * verbatim, returns the raw output, never logs content, and always uses store:false. The result
 * is untrusted until core validates it.
 */
export interface ModelPort {
  readonly model: string;
  readonly contextWindow: number;
  call(stage: ModelStage, request: ModelRequest, options: ModelDispatchOptions): Promise<unknown>;
  countTokens(text: string): number;
  /**
   * Optional (Phase 0 addendum 1). Whether the adapter's full provider request for this exact
   * `request` fits its own limits, measured on the body it would send (provider framing, model
   * id, schema). Synchronous, content-free, never logs. Core consults it during candidate qualification
   * and regroup planning: its own count AND this hook
   * when present; when absent, its own count alone. A throw counts as false.
   */
  fits?(stage: ModelStage, request: ModelRequest): boolean;
  /** Send the strict amendment request as supplied and return the parsed object. */
  detectChanges?(request: DetectChangesRequest, options?: CallOptions): Promise<DetectChangesResponse>;
  /** Send the strict amendment request as supplied and return the parsed object. */
  verifyChange?(request: VerifyChangeRequest, options?: CallOptions): Promise<VerifyChangeResponse>;
}

/** Core helper over ModelPort.call for the plain extract stage (prompt, spec and validation from core). */
export type ExtractHelper = (model: ModelPort, input: ExtractInput, options: CallOptions) => Promise<ExtractedCandidate[]>;

export interface EmbedderPort {
  readonly model: string;
  readonly dimensions: number;
  /** Returns unit vectors in input order; throws embedding_failed on provider failure. */
  embed(texts: readonly string[], options: CallOptions): Promise<Float32Array[]>;
}

/** Checked at send time; fails closed. phase: before building, right before dispatch, after the await. */
export interface ModelGate {
  assertOpen(owner: OwnerId, phase: "pre-send" | "dispatch" | "post-send"): Promise<void>;
}

export interface ClockAndHash {
  /** Wall-clock time (epoch ms) for timestamps only. May step; never use it for elapsed time. */
  nowMs(): number;
  /** Monotonic milliseconds for deadlines and elapsed time only (host: performance.now()). Never steps back. */
  monotonicMs(): number;
  sha256Hex(bytes: Uint8Array | string): Promise<string>;
  hmacHex(key: CryptoKey | Uint8Array, bytes: Uint8Array | string): Promise<string>;
}

export interface TokenCounter {
  countTokens(text: string): number;
}

export interface SemanticBudget {
  reserve(owner: OwnerId, budgetClass: "capture" | "recall" | "import", estimate: number): Promise<{ reservationId: string } | { denied: true }>;
  settle(reservationId: string, actual: number): Promise<void>;
}
