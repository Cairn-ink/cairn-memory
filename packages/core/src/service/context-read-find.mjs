import { validateObject } from "../capture/validate.mjs";
import { FUSION_PRESETS } from "../decisions.mjs";
import { CoreError } from "../errors.mjs";
import { prepareCoreText } from "../privacy/text.mjs";
import { canonicalKey, rankScores } from "../retrieval/bm25.mjs";
import { COMPACT_RRF_PRESETS, fuseCandidates, RRF_PRESETS } from "../retrieval/fusion.mjs";
import { REPRESENTATION_VERSION, TOKENIZER_VERSION } from "../retrieval/tokenize.mjs";
import { entry } from "./entry.mjs";
import { assertContextVisible, contextCardVerdict, hasContextCardLoader, legacyContextCard, legacyRef, responseBytes,
  runContextRead, snapshotContextCall } from "./context-read-evidence.mjs";
import { checkRow } from "./context-read-fetch.mjs";
import { CONTEXT_HORIZON, contextReadSet, findCandidatesInput, itemRef, readSetBinding,
  namespaceSlot } from "./context-read-input.mjs";
import { CONTEXT_VERSION, isReadMac, newRankingId, readTokenSigner } from "./context-read-tokens.mjs";
import { hydrateMemoryRows } from "./reads.mjs";
import { embedRecallQuery } from "./recall.mjs";

/** @import { CallOptions, ClockAndHash, ContextCandidateDiagnostics, ContextReadSet, FindCandidatesInput,
  FindCandidatesResult, ContextIndexObservation, ContextMemoryRef, ContextReadRef, ContextReadStore, ContextReadType,
  EmbedQuery, ItemRef, ModelGate, ReadContractStorage, StoredDocumentCardRecord, Tx } from "../ports/index.d.ts" */
/** @typedef {Awaited<ReturnType<ContextReadStore["snapshotState"]>>} Generations */
/** @typedef {FindCandidatesResult["items"]} Items */
/** @typedef {{ items: Items, diagnostics: ContextCandidateDiagnostics, token: Cursor }} Ranking */
/** @typedef {{v: 1, r: string, b: string, c: string, a: string, g: string, e: number, p: number, q?: string}} Cursor */
/** @typedef {ReturnType<typeof readTokenSigner>} Signer */
/** @typedef {Awaited<ReturnType<EmbedQuery["embedQuery"]>>} Embedding */
/** @typedef {{ result?: Promise<EmbeddingAttempt>, preflight?: Promise<boolean>, attempt?: EmbeddingAttempt,
 * fillCause?: "timeout" | "unavailable" }} QueryEmbedding */
/** @typedef {{ embedding: Embedding, elapsed: number } | { cause: "unavailable" | "timeout", elapsed: number, skipped?: boolean }} EmbeddingAttempt */
/** @typedef {{ ref: ItemRef, score: number, qualified: ContextMemoryRef }} SemanticMemoryRow */
/** @typedef {Awaited<ReturnType<NonNullable<ContextReadStore["cardVector"]>>>} CardVectorResult */
/** @typedef {Pick<ReadContractStorage<StoredDocumentCardRecord>, "contextRead" | "fence" | "uow" | "capabilities" | "documentCards"> &
 * Partial<Pick<ReadContractStorage, "vector" | "hydrate">>} Storage */

// Preserve the entire qualified JSON ref, including revisions and future fields.
/** @param {ContextReadRef} ref @param {FindCandidatesInput["intent"]} intent */
function cardVerdictKey(ref, intent) {
  return JSON.stringify([ref, intent], (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

const RANKING_LIMIT = 128;
const RANKING_TTL_MS = 300_000;
const config = /** @type {const} */ ({
  family: "local", preset: "rrf-k60-d12", embedder: null,
  tokenizer: TOKENIZER_VERSION, representation: REPRESENTATION_VERSION,
});
const cursorFields = ["v", "r", "b", "c", "a", "g", "e", "p"];

/** @param {unknown} value @returns {Cursor} */
function cursorPayload(value) {
  try {
    const data = validateObject(value, [...cursorFields, "q"]);
    const { v, r, b, c, a, g, e, p, q } = data;
    const withQuery = Object.hasOwn(data, "q");
    if (Object.keys(data).length !== cursorFields.length + Number(withQuery) || (withQuery && !isReadMac(q)) ||
        v !== 1 || typeof r !== "string" || !r || r.length > 200 ||
        !isReadMac(b) || !isReadMac(c) || !isReadMac(a) || !isReadMac(g) ||
        typeof e !== "number" || !Number.isSafeInteger(e) || typeof p !== "number" ||
        !Number.isSafeInteger(p) || p < 1 || p > CONTEXT_HORIZON) throw new CoreError("invalid_cursor");
    return { v, r, b, c, a, g, e, p, ...(typeof q === "string" && { q }) };
  } catch {
    throw new CoreError("invalid_cursor");
  }
}

const compactPreset = "rrf-k60-d64-compact";

/** @param {readonly ContextReadType[]} types @param {boolean} semantic @param {boolean} available
 * @param {ContextCandidateDiagnostics["trace"]["preset"]} preset
 * @returns {ContextCandidateDiagnostics} */
function preflight(types, semantic, available, preset) {
  return {
    channels: {
      lexical: { state: "unavailable", causes: ["unavailable"] },
      semantic: semantic ? { state: "absent", causes: ["absent"] } : { state: "disabled", causes: ["disabled", "absent"] },
    },
    coverage: {
      status: "unavailable",
      byType: Object.fromEntries(types.map(type => [type, {
        eligible: null, indexed: null, embedded: null, scanned: null, embeddedFraction: null, scannedFraction: null,
      }])),
      freshness: "unverified",
      maintenance: { available, state: "rebuilding", buildState: "rebuilding", reason: null, progress: null },
      depths: { lexical: 0, semantic: 0 },
      omitted: { lexical: null, semantic: null, horizon: null },
      stops: { deadline: false, budget: false },
    },
    trace: { requested: semantic ? "hybrid" : "lexical", effective: "lexical", ...config, preset,
      timings: { maintenanceMs: 0, lexicalMs: 0, semanticPreflightMs: 0, embeddingMs: 0, fusionMs: 0 } },
  };
}

/** @param {ContextCandidateDiagnostics} diagnostics @param {readonly ContextReadType[]} types
 * @param {ContextIndexObservation} observed @param {number | null} matched @param {number} horizon
 * @param {boolean} cardTimedOut @param {boolean} lexicalCapped */
function applyCoverage(diagnostics, types, observed, matched, horizon, cardTimedOut, lexicalCapped) {
  const { coverage, channels } = diagnostics;
  const cardPending = observed.cardPending || cardTimedOut;
  channels.lexical = { state: "ready", causes: observed.cardPending ? ["card_index_rebuilding"] : [] };
  coverage.status = cardPending || lexicalCapped ? "partial" : "complete";
  coverage.freshness = "current";
  for (const type of types) {
    if (type === "card" && cardPending) continue;
    const counts = observed.byType[type];
    if (!counts) throw new CoreError("internal_error");
    const unknown = counts.eligible === null || counts.indexed === null;
    coverage.byType[type] = { ...counts, embedded: null, scanned: unknown ? null : 0,
      embeddedFraction: null, scannedFraction: unknown ? null : counts.eligible === 0 ? 1 : 0 };
  }
  coverage.depths.lexical = horizon;
  coverage.omitted.lexical = cardPending || matched === null ? null : Math.max(0, matched - horizon);
  coverage.omitted.horizon = 0;
}

/** @param {EmbedQuery} embedQuery @param {ModelGate | undefined} gate @param {string} owner @param {string} query
 * @param {() => number} now @param {CallOptions & {deadlineAtMs: number}} options
 * @param {(options: CallOptions) => Promise<boolean>} [preflight]
 * @returns {Promise<EmbeddingAttempt>} */
async function attemptEmbedding(embedQuery, gate, owner, query, now, options, preflight) {
  const started = now();
  // Reserve time for vector retrieval, lexical fallback and assembly.
  const allowance = (options.deadlineAtMs - started) / 2;
  if (allowance < (preflight ? 10 : 1) || options.signal?.aborted) return { cause: "timeout", elapsed: 0 };
  const timeout = AbortSignal.timeout(Math.ceil(allowance));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const deadlineAtMs = started + allowance;
  let onAbort = () => {};
  const expired = new Promise(resolve => {
    onAbort = () => resolve(undefined);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  let skipped = false;
  async function request() {
    if (preflight && !await preflight({ signal, deadlineAtMs })) {
      skipped = true;
      return;
    }
    await gate?.assertOpen(owner, "dispatch");
    if (signal.aborted || now() >= deadlineAtMs) return;
    return embedRecallQuery(embedQuery, owner, prepareCoreText(query), { signal, deadlineAtMs });
  }
  try {
    const embedding = await Promise.race([request(), expired]);
    const ended = now();
    const elapsed = ended - started;
    if (signal.aborted || ended >= deadlineAtMs) return { cause: "timeout", elapsed };
    if (embedding && typeof embedding.model === "string" && embedding.model &&
        embedding.vector instanceof Float32Array && embedding.vector.length > 0) return { embedding, elapsed };
    return { cause: "unavailable", elapsed, skipped };
  } catch (error) {
    const ended = now();
    const timeout = signal.aborted || ended >= deadlineAtMs || (error instanceof CoreError && error.code === "model_timeout");
    return { cause: timeout ? "timeout" : "unavailable", elapsed: ended - started };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** @param {Storage} storage @param {Tx} tx @param {ContextReadSet} readSet @param {Embedding} embedding
 * @param {number} horizon @param {CallOptions} options */
async function semanticCandidates({ vector, hydrate, fence }, tx, readSet, { vector: query, model }, horizon, options) {
  if (!vector || !hydrate) return;
  const result = await vector.vector(tx, readSet, query, model, horizon, options);
  const candidates = result.rows.filter(({ ref, distance }) =>
    ref.type === "memory" && readSet.namespaces.includes(ref.namespace) && Number.isFinite(distance));
  if (candidates.length === 0) return { rows: [], coverage: result.coverage };
  const visible = new Set((await fence.assertVisible(tx, readSet, candidates.map(({ ref }) => ref))).map(canonicalKey));
  const qualified = candidates.filter(({ ref }) => visible.has(canonicalKey(ref)));
  const memories = await hydrateMemoryRows(hydrate, tx, readSet, qualified.map(({ ref }) => ref), "recall");
  const seen = new Set();
  /** @type {SemanticMemoryRow[]} */
  const rows = [];
  for (const { ref, distance } of qualified) {
    const key = canonicalKey(ref);
    const memory = memories.get(key);
    if (!memory || memory.historical || !Number.isSafeInteger(memory.revision) || memory.revision < 1 || seen.has(key)) continue;
    seen.add(key);
    rows.push({ ref, score: 1 - distance, qualified: { type: "memory", id: ref.id, scope: memory.scope, revision: memory.revision } });
  }
  return { rows, coverage: result.coverage };
}

/** @param {Ranking} ranking @param {number} position @param {number} limit @param {Signer} signer
 * @returns {Promise<FindCandidatesResult>} */
async function page({ items, diagnostics, token }, position, limit, signer) {
  const last = Math.min(items.length, position + limit);
  for (let end = last; end > position || items.length === 0 && end === 0; end--) {
    const nextCursor = end < items.length ? await signer.encode("cursor", { ...token, p: end }) : null;
    /** @type {FindCandidatesResult} */
    const result = { version: CONTEXT_VERSION, items: items.slice(position, end), ...diagnostics, nextCursor };
    if (responseBytes({ ...result, items: result.items.map(item => ({ ...item, ref: legacyRef(item.ref, true) })) }) <= 65536) {
      return structuredClone(result);
    }
  }
  throw new CoreError("context_item_too_large");
}

/** @param {() => void} callback @param {number} delayMs */
function scheduleUnrefTimeout(callback, delayMs) {
  const timeout = setTimeout(callback, delayMs);
  (/** @type {{unref?: () => void}} */ (/** @type {unknown} */ (timeout))).unref?.();
  return () => clearTimeout(timeout);
}

/** @param {{storage: Storage, clock: ClockAndHash, embedQuery?: EmbedQuery, gate?: ModelGate,
 * memoryQueryTarget?: {model: string, dimensions: number},
 * cardQueryTarget?: {model: string, dimensions: number},
 * scheduleProbeWait?: typeof scheduleUnrefTimeout}} deps
 */
export function findCandidatesMethod({ storage, clock, embedQuery, gate, memoryQueryTarget, cardQueryTarget,
  scheduleProbeWait = scheduleUnrefTimeout }) {
  const { contextRead: store, fence, uow, documentCards } = storage;
  const cardsEnabled = hasContextCardLoader(documentCards);
  const documentCardsOnly = storage.capabilities.documentCards && !storage.capabilities.cards;
  const queryTarget = cardQueryTarget ?? memoryQueryTarget;
  const cardProbe = cardQueryTarget ? store?.cardVectorsStoredForTarget : store?.cardVectorsStored;
  const now = () => clock.monotonicMs();

  /** @param {CallOptions} options */
  function cardWorkOptions(options) {
    const started = now();
    return { ...options, deadlineAtMs: started + Math.min(250, Math.max(0, (options.deadlineAtMs ?? Infinity) - started) / 3) };
  }

  /** @param {CallOptions} options */
  const expired = options => options.signal?.aborted || now() >= (options.deadlineAtMs ?? Infinity);
  /** @param {FindCandidatesInput} input */
  function semanticSelection({ semantic, intent, types }) {
    const hasVector = storage.capabilities.semanticRetrieval === true && !!storage.vector;
    const semanticRequested = semantic ?? (!!embedQuery && hasVector);
    const memoryVector = semanticRequested && hasVector && intent === "current" && types.includes("memory");
    const cardVector = (!queryTarget || !!cardQueryTarget) && semantic !== false && intent === "current" && types.includes("card") &&
      storage.capabilities.semanticRetrieval === true && !!store?.cardVector;
    const queryEmbedder = memoryVector || (cardVector && cardProbe) ? embedQuery : undefined;
    return { semanticRequested, memoryVector, cardVector, queryEmbedder };
  }

  // Preflight and ranking can run in different transactions, including during assembly.
  // Keep the fill outcome on the query memo shared by those two phases.
  /** @param {QueryEmbedding} memo @returns {NonNullable<CallOptions["onDiagnostic"]>} */
  function observeFill(memo) {
    return ({ stage, reason }) => {
      if (stage === "memory_vector_fill" && (reason === "timeout" || reason === "unavailable")) memo.fillCause = reason;
    };
  }

  /** @param {ContextReadSet} readSet @param {NonNullable<typeof queryTarget>} target
   * @param {boolean} memoryVector @param {boolean} cardVector @param {number} depth */
  function targetPreflight(readSet, target, memoryVector, cardVector, depth) {
    return (/** @type {CallOptions} */ call) => {
      const active = () => !call.signal?.aborted && now() < (call.deadlineAtMs ?? Infinity);
      const options = { ...call, target };
      return uow.run(readSet.owner, { readOnly: true }, async tx => {
        if (active() && memoryVector &&
            await store?.memoryVectorsStoredForTarget?.(tx, readSet, { ...options, depth }).catch(() => false) === true) return active();
        if (!active() || !cardVector) return false;
        const cardOptions = cardWorkOptions(options);
        return !expired(cardOptions) &&
          await store?.cardVectorsStoredForTarget?.(tx, readSet, { ...cardOptions, target }) === true && !expired(cardOptions);
      }).catch(() => false);
    };
  }

  /** @param {QueryEmbedding} memo @param {EmbedQuery} queryEmbedder @param {string} owner
   * @param {string} query @param {CallOptions & {deadlineAtMs: number}} options
   * @param {(options: CallOptions) => Promise<boolean>} [preflight] */
  function startEmbedding(memo, queryEmbedder, owner, query, options, preflight) {
    return memo.result ??= attemptEmbedding(queryEmbedder, gate, owner, query, now, options,
      preflight && (call => memo.preflight = preflight({ ...call, onDiagnostic: observeFill(memo) })))
      .then(attempt => { memo.attempt = attempt; return attempt; });
  }

  /** @param {ContextReadSet} readSet @param {FindCandidatesInput} input
   * @param {CallOptions & {deadlineAtMs: number}} options */
  function startAssemblyEmbedding(readSet, input, options) {
    if (!store || storage.capabilities.contextRead !== true) return;
    const { memoryVector, cardVector, queryEmbedder } = semanticSelection(input);
    if (!memoryVector || !queryEmbedder) return queryTarget ? {} : undefined;
    /** @type {QueryEmbedding} */
    const memo = {};
    // Lexical preflight can fail before find needs to join the embedding.
    void startEmbedding(memo, queryEmbedder, readSet.owner, input.query, options,
      queryTarget && targetPreflight(readSet, queryTarget, memoryVector, cardVector,
        COMPACT_RRF_PRESETS[compactPreset].depth)).catch(() => {});
    return memo;
  }

  /** @param {Tx} tx @param {ContextReadSet} readSet @param {ContextReadRef} ref
   * @param {FindCandidatesInput["intent"]} intent @param {Generations | undefined} generations
   * @param {Set<string>} [visible] @param {CallOptions} [options] */
  async function visibleCard(tx, readSet, ref, intent, generations, visible, options) {
    if (cardsEnabled) {
      if (!visible || !options) return !!await contextCardVerdict(documentCards, tx, ref);
      const key = cardVerdictKey(ref, intent);
      if (visible.has(key)) return true;
      let snapshotOnly = false;
      const verdict = await contextCardVerdict(documentCards, tx, ref, undefined, undefined, undefined, undefined,
        safe => { snapshotOnly = safe; });
      if (verdict && snapshotOnly && !expired(options)) visible.add(key);
      return !!verdict;
    }
    if (!store) return false;
    const [row] = await store.evidence(tx, readSet, [ref], intent ?? "current");
    const lineageEnabled = generations?.[namespaceSlot(readSet, ref.scope)]?.lineage !== undefined;
    return !!row && legacyContextCard(row, lineageEnabled) && !checkRow(ref, row);
  }

  /** @param {Tx} tx @param {ContextReadSet} readSet @param {Embedding} embedding @param {number} horizon
   * @param {CallOptions & { rankFirst?: boolean }} options @param {Set<string>} [visible] */
  async function semanticCardCandidates(tx, readSet, { vector, model }, horizon, options, visible) {
    const result = await store?.cardVector?.(tx, readSet, vector, model, horizon, options);
    if (!result?.coverage.embedded) return;
    const candidates = result.coverage.complete ? result.rows.filter(({ ref, distance }) =>
      ref.type === "card" && namespaceSlot(readSet, ref.scope) >= 0 && Number.isFinite(distance)) : [];
    const generations = !cardsEnabled && candidates.length ? await store?.snapshotState(tx, readSet, ["card"]) : undefined;
    const seen = new Set();
    /** @type {{ ref: ItemRef, score: number, qualified: CardVectorResult["rows"][number]["ref"] }[]} */
    const rows = [];
    for (const { ref: qualified, distance } of candidates) {
      if (expired(options)) return;
      const ref = itemRef(qualified);
      const key = canonicalKey(ref);
      if (seen.has(key) || !await visibleCard(tx, readSet, qualified, "current", generations, visible, options)) continue;
      seen.add(key);
      rows.push({ ref, score: 1 - distance, qualified });
    }
    if (!expired(options)) return { rows, coverage: result.coverage };
  }

  /** @param {Items} items */
  const fenceRefs = items => items.flatMap(({ ref }) => cardsEnabled && ref.type === "card" ? [] : [ref]);
  /** @type {Map<string, Ranking>} */
  const rankings = new Map();
  function expireRankings() {
    const now = clock.nowMs();
    for (const [id, { token }] of rankings) if (now >= token.e) rankings.delete(id);
  }
  const run = entry(async (/** @type {ContextReadSet} */ value, /** @type {FindCandidatesInput} */ args,
    /** @type {CallOptions} */ options, /** @type {boolean} */ forAssembly, /** @type {QueryEmbedding} */ memo,
    /** @type {boolean} */ compact, /** @type {number | undefined} */ maxItems, /** @type {boolean} */ rankCardsFirst) => {
    const readSet = contextReadSet(value);
    const input = findCandidatesInput(args, compact && typeof uow.runContextRead === "function");
    if (!store || storage.capabilities.contextRead !== true) throw new CoreError("capability_unavailable");
    const { query, types, intent, semantic, cursor, limit } = input;
    const selection = { types, intent };
    const mixed = types.includes("memory") && types.includes("card");
    const { semanticRequested, memoryVector, cardVector, queryEmbedder } = semanticSelection(input);
    const deadlineAtMs = Math.min(clock.monotonicMs() + input.deadlineMs, options.deadlineAtMs ?? Infinity);
    const stopped = () => options.signal?.aborted || clock.monotonicMs() >= deadlineAtMs;
    const preset = compact ? compactPreset : config.preset;
    const { depth: presetDepth, weights } = compact ? COMPACT_RRF_PRESETS[compactPreset] : RRF_PRESETS[config.preset];
    const channelHorizon = compact ? presetDepth : CONTEXT_HORIZON;
    const fusionDepth = Math.max(presetDepth, Math.min(channelHorizon, maxItems ?? presetDepth));
    const fusionLimit = compact ? Math.max(presetDepth, maxItems ?? presetDepth) : channelHorizon;
    const diagnostics = preflight(types, semanticRequested, store.maintenanceAvailable, preset);
    let hybridRequested = semanticRequested && !queryTarget;
    /** @returns {{ diagnostics: ContextCandidateDiagnostics, code: "index_unavailable", retryable?: never }} */
    const unavailable = () => {
      if (uow.runContextRead) diagnostics.coverage.status = "unavailable";
      if (stopped()) {
        diagnostics.channels.lexical = { state: "timeout", causes: ["timeout"] };
        diagnostics.coverage.stops.deadline = true;
      }
      return { diagnostics, code: /** @type {const} */ ("index_unavailable") };
    };
    const portOptions = { signal: options.signal, deadlineAtMs };
    const qualifiedPreflight = queryTarget && targetPreflight(readSet, queryTarget, memoryVector, cardVector, channelHorizon);

    /** @param {Tx} tx */
    async function hasStoredCardVectors(tx) {
      if (stopped()) return false;
      try {
        return await store?.cardVectorsStored?.(tx, readSet, portOptions) === true;
      } catch {
        return false;
      }
    }

    async function prepareSemantic() {
      if (!queryEmbedder) return;
      const attempt = await startEmbedding(memo, queryEmbedder, readSet.owner, query, portOptions, qualifiedPreflight);
      // A card-only probe changes the trace only after finding usable vectors.
      if (memoryVector) recordEmbedding(attempt);
    }

    /** @param {EmbeddingAttempt} attempt */
    function recordEmbedding(attempt) {
      diagnostics.trace.timings.embeddingMs = attempt.elapsed;
      // Failed preflight skips the model. Only the fill failed in this case.
      if ("cause" in attempt && attempt.skipped && memo.fillCause) return;
      if ("cause" in attempt) diagnostics.channels.semantic = { state: "unavailable", causes: [attempt.cause] };
      else diagnostics.trace.embedder = attempt.embedding.model;
    }

    let cardSemanticTimedOut = false;
    /** @param {Tx} tx @param {boolean} [allowCards] @param {Set<string>} [visible] */
    async function readSemantic(tx, allowCards = true, visible) {
      const attempt = memo.attempt;
      if (!attempt || "cause" in attempt) return;
      let memory;
      let card;
      const rankFirst = rankCardsFirst && (!cardQueryTarget ||
        (attempt.embedding.model === cardQueryTarget.model && attempt.embedding.vector.length === cardQueryTarget.dimensions));
      try {
        if (memoryVector) {
          // Always check this snapshot. Only a cache miss reasserts the prior cause.
          const lookup = { ...portOptions, onDiagnostic: observeFill(memo), priorFillCause: memo.fillCause };
          if (memo.fillCause) delete memo.fillCause;
          memory = await semanticCandidates(storage, tx, readSet, attempt.embedding, channelHorizon, lookup);
        }
      } catch {
        diagnostics.channels.semantic = { state: "unavailable", causes: ["unavailable"] };
      }
      if (cardVector && allowCards) {
        const cardOptions = mixed ? cardWorkOptions(portOptions) : portOptions;
        if (rankFirst || !cardQueryTarget ||
            await store?.cardVectorsStoredForTarget?.(tx, readSet, { ...cardOptions, target: cardQueryTarget }).catch(() => false) === true) {
          card = await semanticCardCandidates(tx, readSet, attempt.embedding, channelHorizon,
            rankFirst ? { ...cardOptions, rankFirst: true } : cardOptions, visible).catch(() => undefined);
          if (card && !cardQueryTarget) {
            hybridRequested = true;
            diagnostics.trace.requested = "hybrid";
            if (!memoryVector) {
              diagnostics.channels.semantic = { state: "absent", causes: ["absent"] };
              recordEmbedding(attempt);
            }
          }
        }
        cardSemanticTimedOut = mixed && expired(cardOptions) === true;
        if (cardSemanticTimedOut) card = undefined;
      }
      if (queryTarget) {
        recordEmbedding(attempt);
        if (stopped()) return;
        if (!memory?.coverage.complete) memory = undefined;
      }
      const memoryRows = memory?.coverage.complete ? memory.rows : [];
      // Sort by increasing distance through 1 - distance. Ties use namespace (null first), type, then id in UTF-8 order.
      const cardRows = card?.coverage.complete ? card.rows : [];
      const rows = cardRows.length ? rankScores([...memoryRows, ...cardRows]) : memoryRows;
      if (cardRows.length) {
        const { lexicalWeight, vectorWeight } = FUSION_PRESETS.hosted;
        const total = weights[0] + weights[1];
        const hostedTotal = lexicalWeight + vectorWeight;
        diagnostics.trace.cardWeights = [total * lexicalWeight / hostedTotal, total * vectorWeight / hostedTotal];
        diagnostics.trace.cardWeightsRule = "max-v1";
      }
      if (rows.length) {
        diagnostics.channels.semantic = { state: "ready", causes: [] };
        if (queryTarget) hybridRequested = true;
      }
      // Null: a ranked lookup checks only the cards it needs, so it has no totals.
      return { rows, memory: memory?.coverage, card: card && (rankFirst ? null : card.coverage) };
    }

    const prepareLexical = async () => {
      if (stopped()) return false;
      if (store.prepareLexical) {
        const started = clock.monotonicMs();
        try {
          diagnostics.trace.maintenance = await store.prepareLexical(readSet, selection, portOptions);
        } catch (error) {
          if (error instanceof CoreError && error.code === "index_unavailable") return false;
          throw error;
        } finally {
          diagnostics.trace.timings.maintenanceMs += clock.monotonicMs() - started;
        }
      }
      return true;
    };

    /** @type {{ index: string, generations: string, lexical: Awaited<ReturnType<ContextReadStore["lexical"]>> } | undefined} */
    let pendingLexical;
    let reuseEmbedding = true;
    const optional = queryTarget ? new AbortController() : undefined;
    const optionalSignal = optional && (options.signal ? AbortSignal.any([options.signal, optional.signal]) : optional.signal);
    async function prepareFirstPage() {
      const started = now();
      const cap = Math.min(250, (deadlineAtMs - started) / 6);
      if (semanticRequested && !embedQuery) return { diagnostics, code: /** @type {const} */ ("invalid_input") };
      const prepared = queryTarget && queryEmbedder ? undefined : prepareLexical();
      if (queryTarget && queryEmbedder) {
        const attempt = startEmbedding(memo, queryEmbedder, readSet.owner, query,
          { ...portOptions, signal: optionalSignal }, qualifiedPreflight);
        // A synchronous lexical commit can consume the stored-vector check's slice.
        // Give qualification a head start before continuing lexical work.
        if (!prepared && memo.preflight) {
          const delayMs = cap - (now() - started);
          if (delayMs > 0) {
            let clear = () => {};
            const capped = new Promise(resolve => {
              clear = scheduleProbeWait(() => resolve(undefined), delayMs);
            });
            try {
              await Promise.race([memo.preflight, attempt, capped]);
            } finally {
              clear();
            }
          }
        }
      }
      if (!await (prepared ?? prepareLexical())) return unavailable();
      if (!queryTarget && queryEmbedder && (!forAssembly || !memo.result) &&
          (memoryVector || await uow.run(readSet.owner, { readOnly: true }, hasStoredCardVectors).catch(() => false))) {
        await prepareSemantic();
      }
    }

    const rank = () => runContextRead(uow, readSet.owner, options.signal, async tx => {
      const signer = readTokenSigner(await store.identity(tx));
      const requestArgs = [readSetBinding(readSet), query, types, intent];
      const semanticArgs = [...requestArgs, semantic ?? "auto"];
      const lexicalRequest = () => signer.bind("ranking-request", [...requestArgs, queryTarget ? semantic ?? "auto" : false]);
      const request = semanticRequested ? await signer.bind("ranking-request", semanticArgs) : await lexicalRequest();
      const configuration = await signer.bind("ranking-config", [config, queryTarget ? "lexical" : diagnostics.trace.requested, diagnostics.trace.effective]);
      const access = await signer.bind("access", readSet.accessGenerations);
      const semanticRequest = () => signer.bind("ranking-request", [...semanticArgs, diagnostics.trace.embedder]);
      const semanticConfig = () => {
        const { cardWeights, cardWeightsRule } = diagnostics.trace;
        return signer.bind("ranking-config", [config, "hybrid", diagnostics.channels.semantic.state,
          ...(cardWeights ? [cardWeights, cardWeightsRule] : [])]);
      };
      if (cursor !== undefined) {
        const token = cursorPayload(await signer.decode("cursor", cursor));
        if (token.q === undefined) {
          if ((!queryTarget && semanticRequested) || token.b !== await lexicalRequest() || token.c !== configuration) throw new CoreError("invalid_cursor");
        } else if (token.q !== (semanticRequested ? request : await signer.bind("ranking-request", semanticArgs))) {
          throw new CoreError("invalid_cursor");
        }
        expireRankings();
        const ranking = rankings.get(token.r);
        if (!ranking || token.a !== access || token.g !== ranking.token.g || token.e !== ranking.token.e ||
            token.p >= ranking.items.length) throw new CoreError("cursor_stale");
        const current = await store.observeIndex(tx, readSet, selection, portOptions);
        if (!current.ready || await signer.bind("index", current.indexState) !== token.g) throw new CoreError("cursor_stale");
        if (token.q !== undefined) {
          if (!semanticRequested && !cardVector) throw new CoreError("cursor_stale");
          // Validate the cursor before dispatch. Recheck the index in the
          // transaction that qualifies the channel and delivers the page.
          // Without a recorded card embedding, the binding matches the unset model.
          if (queryEmbedder && !memo.result &&
              (queryTarget || memoryVector || (token.b !== await semanticRequest() && await hasStoredCardVectors(tx)))) return { embed: true };
          await readSemantic(tx);
          if (!hybridRequested || token.b !== await semanticRequest() || token.c !== await semanticConfig()) throw new CoreError("cursor_stale");
        }
        const result = await page(ranking, token.p, limit, signer);
        const generations = !cardsEnabled && result.items.some(({ ref }) => ref.type === "card")
          ? await store.snapshotState(tx, readSet, types) : undefined;
        for (const { ref } of result.items) {
          if (ref.type === "card" && !await visibleCard(tx, readSet, ref, intent, generations)) throw new CoreError("cursor_stale");
        }
        await assertContextVisible(fence, tx, readSet, fenceRefs(result.items), intent, "cursor_stale");
        return { result };
      }

      const observed = await store.observeIndex(tx, readSet, selection, portOptions);
      diagnostics.coverage.maintenance = { ...observed.maintenance };
      if (!observed.ready) return { ...unavailable(),
        retryable: types.includes("memory") && observed.memoryReplacementInProgress === true && !stopped(), stopped };
      if (stopped()) return unavailable();
      const started = clock.monotonicMs();
      let lexical;
      const lexicalWitness = queryTarget && (pendingLexical || memo.result && !memo.attempt) ? {
        index: JSON.stringify(observed.indexState),
        generations: JSON.stringify(await store.snapshotState(tx, readSet, ["memory", "card"])),
      } : undefined;
      const sameSnapshot = pendingLexical && pendingLexical.index === lexicalWitness?.index &&
        pendingLexical.generations === lexicalWitness?.generations;
      if (sameSnapshot && pendingLexical) lexical = pendingLexical.lexical;
      else {
        try {
          lexical = await store.lexical(tx, readSet, selection, query, channelHorizon, portOptions);
        } catch (error) {
          if (error instanceof CoreError && error.code === "index_unavailable") return unavailable();
          throw error;
        } finally {
          diagnostics.trace.timings.lexicalMs += clock.monotonicMs() - started;
        }
      }
      if (stopped()) return unavailable();

      if (lexicalWitness && !memo.attempt) {
        pendingLexical = { ...lexicalWitness, lexical };
        return { embed: true };
      }
      if (queryTarget && memo.attempt && "cause" in memo.attempt) recordEmbedding(memo.attempt);
      if (!queryTarget && forAssembly && memo.result) {
        // Release the read transaction before waiting on the model. If the
        // attempt is pending, repeat lexical and vector in a shared snapshot.
        if (!memo.attempt) return { embed: true };
        if (memoryVector) recordEmbedding(memo.attempt);
      }
      /** @param {(typeof lexical.rows)[number]} row */
      const qualify = ({ ref, score }) => {
        if (namespaceSlot(readSet, ref.scope) < 0 || !types.includes(ref.type)) throw new CoreError("index_unavailable");
        return { ref: itemRef(ref), qualified: ref, score };
      };
      const lexicalRows = lexical.rows.map(qualify);
      const hasCardHits = lexicalRows.some(({ ref }) => ref.type === "card");
      const generations = forAssembly || (!cardsEnabled && hasCardHits) ? await store.snapshotState(tx, readSet, types) : undefined;
      // One attempt, one snapshot. Cursor validation and hydration check independently.
      /** @type {Set<string> | undefined} */
      const visible = cardsEnabled ? new Set() : undefined;
      let accepted = lexicalRows;
      let cardLexicalTimedOut = lexical.cardTimedOut === true;
      if (hasCardHits) {
        const cardOptions = mixed ? cardWorkOptions(portOptions) : portOptions;
        accepted = [];
        for (const row of lexicalRows) {
          if (mixed && expired(cardOptions)) break;
          if (row.ref.type !== "card" || await visibleCard(tx, readSet, row.qualified, intent, generations, visible, cardOptions)) accepted.push(row);
        }
        if (mixed && expired(cardOptions)) cardLexicalTimedOut = true;
      }
      // A changed snapshot can still rank memories using the query vector and fresh rows.
      const semanticResult = !memoryVector && (!reuseEmbedding || pendingLexical && !sameSnapshot)
        ? undefined : await readSemantic(tx, !cardLexicalTimedOut, visible);
      const cardTimedOut = cardLexicalTimedOut || cardSemanticTimedOut;
      if (cardLexicalTimedOut || (!rankCardsFirst && cardSemanticTimedOut)) {
        accepted = (lexical.memoryRows ?? lexical.rows.filter(({ ref }) => ref.type === "memory")).map(qualify);
      }
      const fusionStarted = clock.monotonicMs();
      const semanticState = diagnostics.channels.semantic.state;
      const { cardWeights } = diagnostics.trace;
      const fused = fuseCandidates(accepted, semanticResult?.rows ?? [], {
        preset, depth: fusionDepth, limit: fusionLimit, compactFill: fusionLimit > channelHorizon,
        semanticState, coverageComplete: semanticState === "ready",
        ...(cardWeights && { cardWeights }),
      });
      diagnostics.trace.effective = fused.mode;
      const items = fused.rows.map(({ qualified: ref, fusionScore, channels }, i) => ({ ref, rank: i + 1, fusionScore, channels }));
      diagnostics.trace.timings.fusionMs = clock.monotonicMs() - fusionStarted;
      const coverage = types.includes("card") && !cardsEnabled && documentCardsOnly && !accepted.some(({ ref }) => ref.type === "card")
          ? { ...observed, byType: { ...observed.byType, card: { eligible: 0, indexed: 0 } } } : observed;
      applyCoverage(diagnostics, types, coverage, accepted.length === lexical.rows.length ? lexical.matched : null,
        channelHorizon, cardTimedOut, lexical.matched === null && lexical.rows.length < channelHorizon);
      if (cardLexicalTimedOut) diagnostics.channels.lexical = { state: "ready", causes: ["timeout"] };
      if (cardSemanticTimedOut) {
        diagnostics.channels.semantic = { state: semanticState === "ready" ? "ready" : "timeout", causes: ["timeout"] };
      }
      if (memo.fillCause) {
        diagnostics.coverage.status = "partial";
        const { state, causes } = diagnostics.channels.semantic;
        diagnostics.channels.semantic = {
          state: state === "ready" ? "ready" : memo.fillCause,
          causes: state === "absent" ? [memo.fillCause] : [...new Set([...causes, memo.fillCause])],
        };
      }
      if (compact) diagnostics.coverage.omitted.horizon = fused.unionSize - items.length;
      if (semanticResult?.memory || semanticResult?.card !== undefined) {
        const depth = semanticState === "ready" ? Math.min(semanticResult.rows.length, fusionDepth) : 0;
        diagnostics.coverage.depths.semantic = depth;
        let embeddedTotal = 0;
        let unknown = false;
        for (const type of /** @type {const} */ (["memory", "card"])) {
          const counts = semanticResult[type];
          const byType = diagnostics.coverage.byType[type];
          if (counts === undefined) continue;
          if (counts === null && byType) byType.scanned = byType.scannedFraction = null;
          if (counts === null || (byType && (byType.eligible === null || byType.indexed === null))) {
            unknown = true;
            continue;
          }
          const { eligible, embedded } = counts;
          embeddedTotal += embedded;
          if (!byType) continue;
          Object.assign(byType, {
            embedded, scanned: eligible, embeddedFraction: eligible ? embedded / eligible : 1, scannedFraction: 1,
          });
        }
        diagnostics.coverage.omitted.semantic = unknown ? null : Math.max(0, embeddedTotal - depth);
      }

      // Assembly consumes the qualified horizon and its namespace fence in
      // the search snapshot (legacy context-read-facade.mjs:773–796).
      if (forAssembly) {
        await assertContextVisible(fence, tx, readSet, fenceRefs(items), intent, "evidence_unavailable");
        /** @type {FindCandidatesResult} */
        const result = { ...diagnostics, items, version: CONTEXT_VERSION, nextCursor: null };
        return { result, generations: structuredClone(generations) };
      }

      const ranking = structuredClone(/** @type {Ranking} */ ({
        items, diagnostics, token: { v: 1, r: newRankingId(), b: hybridRequested ? await semanticRequest() : queryTarget ? await lexicalRequest() : request,
          c: hybridRequested ? await semanticConfig() : configuration,
          ...(hybridRequested && { q: semanticRequested ? request : await signer.bind("ranking-request", semanticArgs) }), a: access,
          g: await signer.bind("index", observed.indexState), e: clock.nowMs() + RANKING_TTL_MS, p: 0 },
      }));
      const result = await page(ranking, 0, limit, signer);
      await assertContextVisible(fence, tx, readSet, fenceRefs(result.items), intent, "evidence_unavailable");
      if (result.nextCursor !== null) {
        expireRankings();
        const oldest = rankings.keys().next().value;
        if (rankings.size >= RANKING_LIMIT && oldest !== undefined) rankings.delete(oldest);
        rankings.set(ranking.token.r, ranking);
      }
      return { result };
    }).catch(error => {
      // Postgres preserves the mapped failure at rollback even if the callback handled it.
      if (error instanceof CoreError && error.code === "index_unavailable") return unavailable();
      throw error;
    });
    try {
      if (cursor === undefined) {
        const refused = await prepareFirstPage();
        if (refused) return refused;
      }
      const ranked = await rank();
      if (!("embed" in ranked)) return ranked;
      await prepareSemantic();
      if (!queryTarget && forAssembly && !await prepareLexical()) return unavailable();
      let continued = await rank();
      if (pendingLexical && "code" in continued && !stopped()) {
        // A concurrent write can invalidate lexical maintenance while the
        // snapshot is released. Rebuild only when that witness is lost.
        pendingLexical = undefined;
        reuseEmbedding = false;
        if (!await prepareLexical()) return { code: continued.code, diagnostics: continued.diagnostics };
        continued = await rank();
      }
      if ("embed" in continued) throw new CoreError("internal_error");
      return continued;
    } finally {
      optional?.abort();
    }
  }, undefined, ([readSet, input, options, forAssembly, memo, compact, maxItems, rankCardsFirst]) => {
    const [set, request, call] = snapshotContextCall([readSet, input, options]);
    return /** @type {[ContextReadSet, FindCandidatesInput, CallOptions, boolean, QueryEmbedding, boolean, number | undefined, boolean]} */ (
      [set, request, call, forAssembly, memo, compact, maxItems, rankCardsFirst]);
  });

  /** @param {ContextReadSet} readSet @param {FindCandidatesInput} input @param {CallOptions} options
   * @param {boolean} forAssembly @param {QueryEmbedding} [memo] @param {boolean} [compact] @param {number} [maxItems] @param {boolean} [rankCardsFirst] */
  function search(readSet, input, options, forAssembly, memo = {}, compact = false, maxItems, rankCardsFirst = false) {
    return run(readSet, input, options, forAssembly, memo, compact, maxItems, rankCardsFirst);
  }

  /** @param {Extract<Awaited<ReturnType<typeof run>>, { code: string }>} result */
  function refusalError(result) {
    const error = Object.assign(new CoreError(result.code), { diagnostics: result.diagnostics });
    if ("retryable" in result && result.retryable && !result.stopped()) Object.assign(error, { retryable: true });
    return error;
  }
  return {
    startAssemblyEmbedding,
    /** @type {NonNullable<import("../ports/host.d.ts").MemoryService["findCandidates"]>} */
    async findCandidates(readSet, input, options = {}) {
      const result = await search(readSet, input, options, false);
      if ("code" in result) throw refusalError(result);
      return result.result;
    },
    /** @param {ContextReadSet} readSet @param {FindCandidatesInput} input @param {CallOptions} options
     * @param {QueryEmbedding} memo @param {boolean} [compact] @param {number} [maxItems] @param {boolean} [rankCardsFirst] */
    async findForAssembly(readSet, input, options, memo, compact, maxItems, rankCardsFirst) {
      const found = await search(readSet, input, options, true, memo, compact, maxItems, rankCardsFirst);
      if ("code" in found) throw refusalError(found);
      const { result, generations } = found;
      if (generations === undefined) throw new CoreError("internal_error");
      return { result, generations };
    },
  };
}
