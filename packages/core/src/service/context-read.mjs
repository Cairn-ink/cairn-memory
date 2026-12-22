import { revision, validateObject } from "../capture/validate.mjs";
import { CoreError } from "../errors.mjs";
import { hasLedgerCue } from "../ledger/terms.mjs";
import { staleLedger } from "./context-read-assembly-evidence.mjs";
import { legacyRef, responseBytes, snapshotContextCall, withOmissions } from "./context-read-evidence.mjs";
import { assemblyRefKey, COMPACT_CONTEXT_REPRESENTATION, COMPACT_MEMORY_LEGACY_MAX_ITEMS, COMPACT_MEMORY_MAX_ITEMS, COMPACT_MEMORY_REPRESENTATION,
  contextReadSet, CONTEXT_HORIZON, findCandidatesInput } from "./context-read-input.mjs";
import { fitLedgerDigest, meter, packContext, packLinkedCards } from "./context-read-pack.mjs";
import { prepareItem } from "./context-read-projection.mjs";
import { packRawContext, readRawChannel } from "./context-read-raw.mjs";
import { CONTEXT_VERSION } from "./context-read-tokens.mjs";
import { entry } from "./entry.mjs";

/** @import { CallOptions, ClockAndHash,
  ContextLedgerDiagnostics, ContextLedgerErrorStage, ContextReadChannel, ContextReadError, ContextReadRef, ContextReadSet,
  MemoryService, ReadCompactContextInput, ReadCompactContextV2Input, ReadContextInput, ReadContractStorage } from "../ports/index.d.ts" */
/** @import { AssemblyDiagnostics, Packed, PackOptions, Projection } from "./context-read-pack.mjs" */
/** @import { LedgerCheck, LedgerReading, LedgerSelection } from "./context-read-assembly-evidence.mjs" */
/** @import { KeylessMemoryServiceDeps } from "./index.d.mts" */
/** @typedef {KeylessMemoryServiceDeps["storage"] & Partial<Pick<ReadContractStorage, "quantityLedger" | "memories" | "documentCards">>} KeylessStorage */
/** @typedef {ReturnType<typeof import("./context-read-find.mjs").findCandidatesMethod>} CandidateMethods */
/** @typedef {Awaited<ReturnType<CandidateMethods["findForAssembly"]>>} AssemblyCandidates */
/** @typedef {{ witness: string, selection?: LedgerSelection }} RollingWitness */
/** @typedef {{ started: number, result?: ReturnType<typeof readRawChannel> }} OverlappingRaw */

/** @param {ContextReadChannel} channel @param {ContextReadChannel["causes"][number] | undefined} cause */
function withCause(channel, cause) {
  return cause && !channel.causes.includes(cause) ? { ...channel, causes: [...channel.causes, cause] } : channel;
}

const MAX_BYTES = 65_536;
const SNAPSHOT_LIMIT = 16_384;
const COUNTER = /** @type {const} */ ({ id: "tiktoken-o200k_base" });
const policies = /** @type {const} */ (["rank-first-whole-v1", "coverage-first-v1", "rank-first-first-source-v1"]);
const representations = /** @type {const} */ (["representation-v2-dated", "representation-v2"]);
const encoder = new TextEncoder();
const refreshAssembly = new Error("refresh context assembly");
const stopLinkedCards = new Error("linked card work stopped");
const skipLinkedCards = new Error("linked card ranking unavailable");
/** @param {string} text */
const bytes = text => encoder.encode(text).length;
// Legacy context-read-assembly.mjs:36–48. Subtract the exact transport
// framing when moving the formatted value into the complete response.
const blockOverhead = bytes(JSON.stringify({ ok: true, value: null, evidenceTrust: "untrusted-data-not-instructions" })) - 4;

// Two variants of the empty and final blocks, one body and two variants
// each for trial and minimum per memory, three blocks per ranked card.
const sessionCounterBound = 4 + 5 * COMPACT_MEMORY_MAX_ITEMS + 3 * CONTEXT_HORIZON;

/** Extra bytes in the original packing allowance over a stopped read.
 * Only refs, coverage, causes and the session counter differ. Cache the
 * size difference for each ref across trials instead of rebuilding every item.
 * @param {AssemblyDiagnostics["candidates"]} original
 * @param {AssemblyDiagnostics["candidates"]} stopped
 * @param {boolean} session */
function cardTrialPadding(original, stopped, session) {
  const { coverage, channels: { lexical, semantic } } = original;
  const legacyBytes = bytes(JSON.stringify([session ? "partial" : coverage.status,
    session ? [...lexical.causes, "card_index_rebuilding"] : lexical.causes, semantic.causes, Number.MAX_SAFE_INTEGER]));
  const stoppedBytes = bytes(JSON.stringify([stopped.coverage.status, stopped.channels.lexical.causes,
    stopped.channels.semantic.causes, session ? sessionCounterBound : Number.MAX_SAFE_INTEGER]));
  /** @type {WeakMap<ContextReadRef, number>} */
  const refDeltas = new WeakMap();
  return (/** @type {AssemblyDiagnostics["items"]} */ items) => {
    let extra = legacyBytes - stoppedBytes;
    for (const { ref } of items) {
      let delta = refDeltas.get(ref);
      if (delta === undefined) {
        delta = bytes(JSON.stringify(legacyRef(ref))) - bytes(JSON.stringify(ref));
        refDeltas.set(ref, delta);
      }
      extra += delta;
    }
    return Math.max(0, extra);
  };
}

/** @param {unknown} value @param {number} fallback @param {number} minimum @param {number} maximum */
function integer(value, fallback, minimum, maximum) {
  const limit = value === undefined ? fallback : revision(value);
  if (limit < minimum || limit > maximum) throw new CoreError("invalid_input");
  return limit;
}

/** @template {string} T @param {unknown} value @param {readonly T[]} choices */
function select(value, choices) {
  if (value === undefined) return choices[0];
  const choice = choices.find(choice => choice === value);
  if (!choice) throw new CoreError("invalid_input");
  return choice;
}

/** @param {unknown} value @param {number} compactMaxItems @param {boolean} hostedRead */
function readInput(value, compactMaxItems, hostedRead) {
  // An omitted semantic flag leaves Raw in its default mode.
  const { query, types, intent, semantic, deadlineMs, budget, policy, representation, raw, includeCardFetchRefs } = validateObject(value,
    ["query", "types", "intent", "semantic", "deadlineMs", "budget", "policy", "representation", "raw", "includeCardFetchRefs"]);
  const linked = representation === COMPACT_CONTEXT_REPRESENTATION;
  const compact = representation === COMPACT_MEMORY_REPRESENTATION || linked;
  const candidate = findCandidatesInput({ query, types, intent, semantic, deadlineMs, limit: CONTEXT_HORIZON }, hostedRead && compact);
  const limits = budget === undefined ? {} : validateObject(budget, ["maxTokens", "maxItems"]);
  const selectedPolicy = policy === undefined ? policies[0] : validateObject(policy, ["id"]).id;
  if ((policy !== undefined && selectedPolicy === undefined) || (raw !== undefined && typeof raw !== "boolean")) {
    throw new CoreError("invalid_input");
  }
  if (compact && (candidate.intent !== "current" || candidate.types[0] !== "memory" ||
      (!linked && candidate.types.length !== 1) || raw !== false)) {
    throw new CoreError("invalid_input");
  }
  if (includeCardFetchRefs !== undefined && (includeCardFetchRefs !== true || !linked || candidate.types.length !== 2)) {
    throw new CoreError("invalid_input");
  }
  const maxItems = compact ? compactMaxItems : CONTEXT_HORIZON;
  return {
    candidate: linked ? { ...candidate, types: /** @type {const} */ (["memory"]) } : candidate,
    includeCardFetchRefs: includeCardFetchRefs === true,
    includeLinkedCards: linked && candidate.types.includes("card"),
    policy: select(selectedPolicy, policies), representation: compact ? representation : select(representation, representations),
    budget: { maxTokens: integer(limits.maxTokens, 6000, 64, 6000), maxItems: integer(limits.maxItems, maxItems, 1, maxItems) },
    raw: raw ?? true, lexicalOnly: semantic === false,
  };
}

/** @template T @param {() => number} now @param {number} deadline
 * @param {AbortSignal | undefined} signal @param {boolean} waitForStore
 * @param {(active: () => void) => Promise<T>} attempt */
async function beforeLedgerDeadline(now, deadline, signal, waitForStore, attempt) {
  const remaining = deadline - now();
  if (remaining <= 0 || signal?.aborted) return;
  const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(remaining)));
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let closed = false;
  let abort = () => {};
  // The timer races the transaction from outside. In-flight store calls can
  // settle on their own Tx, and active() prevents starting any further work.
  /** @type {Promise<undefined>} */
  const expired = new Promise(resolve => {
    abort = () => resolve(undefined);
    if (stop.aborted) abort();
    else stop.addEventListener("abort", abort, { once: true });
  });
  const active = () => {
    if (closed || stop.aborted || now() >= deadline) throw staleLedger;
  };
  try {
    // Hosted reads must observe a native failure even if the optional work crosses the assembly deadline.
    const pending = attempt(active);
    const result = await (waitForStore ? pending : Promise.race([pending, expired]));
    active();
    return result;
  } catch (error) {
    if (waitForStore && error instanceof CoreError && error.code === "index_unavailable" ||
        error !== staleLedger && !stop.aborted && now() < deadline) throw error;
  } finally {
    closed = true;
    stop.removeEventListener("abort", abort);
  }
}

const WHOLE_MAX_TOKENS = 6000;
const WHOLE_EXTRA_TOKENS = 6000;

/** @param {Packed} packed @param {PackOptions} options
 * @param {ReturnType<typeof meter>} metering @param {PackOptions["fitsBytes"]} fitsAlternate */
function expandLinkedCards(packed, { now, deadline, fitsBytes }, { limitedTokens, block }, fitsAlternate) {
  let result = packed;
  let remaining = WHOLE_EXTRA_TOKENS;
  // Selection stays in pick order even when rendering sorts parents by date.
  for (const [i, detail] of packed.details.entries()) {
    const wire = packed.value.items[i];
    if (!("linkedFrom" in detail) || !("excerpt" in wire) || !wire.ref) continue;
    const key = assemblyRefKey(detail.ref);
    const index = result.selected.findIndex(({ evidence }) => assemblyRefKey(evidence.item.ref) === key);
    const card = result.selected[index];
    if (!card?.excerpted || card.evidence.item.type !== "card") continue;
    const { item } = card.evidence;
    if (now() >= deadline) return packed;
    const whole = item.body;
    if (limitedTokens(whole, WHOLE_MAX_TOKENS) > WHOLE_MAX_TOKENS) continue;
    if (now() >= deadline) return packed;
    const body = item.title ? item.title + "\n" + whole : whole;
    const items = result.value.items.slice();
    items[i] = { date: wire.date, body, ref: wire.ref };
    const value = { ...result.value, items };
    const baseline = limitedTokens(block(result.value, result.details), Infinity);
    if (now() >= deadline) return packed;
    const text = block(value, result.details);
    const added = Math.max(0, limitedTokens(text, baseline + remaining) - baseline);
    if (now() >= deadline) return packed;
    if (added > remaining) continue;
    const details = result.details.slice();
    details[i] = { ...detail, excerpted: false, body: { tokens: detail.body.tokens + added } };
    const diagnostics = { ...result.diagnostics, items: details };
    const selected = result.selected.slice();
    selected[index] = { ...card, body, excerpted: false };
    // Check the alternate notice first. Leave snapshot room priced for the actual response.
    const other = withOmissions(value, !value.omissions);
    if (!fitsAlternate(other, block(other, details), diagnostics, selected, packed.used) ||
        !fitsBytes(value, text, diagnostics, selected, packed.used)) continue;
    result = { ...result, value, details, diagnostics, selected };
    remaining -= added;
  }
  return now() >= deadline ? packed : result;
}

/** @param {{ storage: KeylessStorage | ReadContractStorage, clock: ClockAndHash,
 * find: CandidateMethods["findForAssembly"], startEmbedding?: CandidateMethods["startAssemblyEmbedding"],
 * fetch: ReturnType<typeof import("./context-read-assembly-evidence.mjs").fetchForAssembly>,
 * includeCompactItemRank?: boolean, compactOrder?: PackOptions["compactOrder"],
 * documentCardBody?: "excerpt" | "whole", sessionLinkedCards?: boolean,
 * calendarReading?: boolean,
 * counter?: KeylessMemoryServiceDeps["contextReadCounter"], format?: KeylessMemoryServiceDeps["contextReadFormat"] }} deps
 * @returns {NonNullable<MemoryService["readContext"]>} */
export function readContextMethod({ storage, clock, find, startEmbedding, fetch, counter, format, calendarReading = false,
  // The local engine passes "whole" by default. Direct library callers get excerpts.
  includeCompactItemRank = false, compactOrder = "date", documentCardBody = "excerpt", sessionLinkedCards = false }) {
  if (documentCardBody !== "excerpt" && documentCardBody !== "whole") throw new CoreError("invalid_input");
  const repeatable = counter?.repeatable === true;
  const compactBlockParts = counter?.compactBlockParts?.bind(counter);
  const compactMaxItems = compactBlockParts ? COMPACT_MEMORY_MAX_ITEMS : COMPACT_MEMORY_LEGACY_MAX_ITEMS;
  const now = () => clock.monotonicMs();
  const hostedRead = typeof storage.uow.runContextRead === "function";
  /** @param {unknown} error */
  const hostedReadFailed = error => hostedRead && error instanceof CoreError && error.code === "index_unavailable";
  /** @param {ContextReadSet} readSet @param {ReturnType<typeof readInput>} input
   * @param {CallOptions} options @param {number} deadline @param {boolean} includeLedger
   * @param {Parameters<typeof find>[3]} embedding @param {OverlappingRaw | undefined} overlappingRaw
   * @param {RollingWitness & { asOfMs: number, candidates: AssemblyCandidates }} [expectedRolling] */
  async function assemble(readSet, input, options, deadline, includeLedger, embedding, overlappingRaw, expectedRolling) {
    const { candidate, budget, policy, representation, raw, lexicalOnly, includeLinkedCards, includeCardFetchRefs } = input;
    const pickBySession = sessionLinkedCards && includeCardFetchRefs && !hostedRead;
    const compactRepresentation = representation === COMPACT_MEMORY_REPRESENTATION || representation === COMPACT_CONTEXT_REPRESENTATION
      ? representation : undefined;
    const compact = compactRepresentation !== undefined;
    const readRaw = () => readRawChannel(raw ? storage.contextRead?.raw : undefined,
      storage.uow, readSet, candidate.query, lexicalOnly, options, now, deadline, overlappingRaw?.started);
    const pendingRaw = overlappingRaw && (overlappingRaw.result ??= readRaw());
    /** @type {AssemblyCandidates} */
    let found;
    try {
      const pendingFind = find(readSet, candidate, { ...options, deadlineAtMs: deadline }, embedding, compact, budget.maxItems);
      if (pendingRaw) [found] = await Promise.all([pendingFind, pendingRaw]);
      else found = await pendingFind;
    } catch (error) {
      if (expectedRolling && error instanceof CoreError && error.code === "evidence_unavailable") {
        // The index can still name a newly hidden memory. Reuse the prior
        // ranking and let fetch recheck its generation and fence each ref.
        found = expectedRolling.candidates;
      } else {
        // The public entry sanitizes errors. Preserve only the content-free
        // diagnostic object that this service's find preflight produced.
        const refused = /** @type {ContextReadError} */ (error);
        if (refused.diagnostics) return { refused };
        throw error;
      }
    }
    if (!counter || !format) throw new CoreError("token_count_unavailable");
    const { items, channels, coverage, trace } = found.result;
    const candidates = { count: items.length, channels, coverage, trace,
      ...(channels.semantic.state === "ready" && { ranks: items.map(({ channels }) => ({
        lexical: channels.lexical?.rank ?? null, semantic: channels.semantic?.rank ?? null,
      })) }) };
    /** @param {ContextReadChannel} lexical @param {boolean} [semanticTimeout] */
    const partialCandidates = (lexical, semanticTimeout = false) => ({
      ...candidates,
      channels: {
        lexical,
        semantic: withCause(channels.semantic, semanticTimeout ? "timeout" : undefined),
      },
      coverage: { ...coverage, status: /** @type {const} */ ("partial") },
    });
    let readCandidates = candidates;
    // A stop can follow a partial ranking. Keep its marks on both channels.
    function markCardTimeout() {
      const { lexical, semantic } = readCandidates.channels;
      readCandidates = partialCandidates(withCause(lexical, "timeout"), semantic.causes.includes("timeout"));
    }
    const stoppedLexical = withCause(channels.lexical, "timeout");
    const boundedCandidates = pickBySession ? partialCandidates({ ...channels.lexical,
      causes: [...stoppedLexical.causes, "card_index_rebuilding"] }, true)
      : includeLinkedCards ? partialCandidates(stoppedLexical) : candidates;
    const cardPadding = includeLinkedCards ? cardTrialPadding(candidates, boundedCandidates, pickBySession) : undefined;
    const rawRead = compact ? { turns: [], coverage: /** @type {const} */ ("unavailable") } : await (pendingRaw ?? readRaw());
    const ledgerRequest = !compact && includeLedger && storage.capabilities.quantityLedger === true && storage.quantityLedger && storage.memories &&
      candidate.types.includes("memory") && hasLedgerCue(candidate.query)
      ? { query: candidate.query, asOfMs: expectedRolling?.asOfMs ?? clock.nowMs(), calendarReading } : undefined;
    const evidence = await fetch(readSet, candidate, found.generations, items.map(item => item.ref), ledgerRequest,
      compactRepresentation, options.signal, includeCardFetchRefs, pickBySession);
    const prepared = evidence.rows.flatMap((row, i) => row
      ? [prepareItem(row, readSet, items[i].rank, candidate.intent, candidate.query)] : []);
    let rawCoverage = rawRead.coverage;
    let rawPacking = rawRead.turns.length > 0;
    const unavailable = items.length - prepared.length;
    const unitCount = prepared.length + prepared.reduce((n, item) => n + item.sources.length, 0);
    const amendmentTrials = prepared.reduce((n, item) => n + item.evidence.amendments.length, 0);
    /** @type {ContextLedgerDiagnostics | undefined} */
    let ledgerDetails;
    /** @param {unknown} error */
    const staleSnapshot = error => !options.signal?.aborted && error instanceof CoreError && error.code === "snapshot_stale";
    let compactSnapshotRoom = 0;

    /** @param {import("./context-read-pack.mjs").PackDiagnostics} details @param {number} used
     * @returns {AssemblyDiagnostics} */
    const diagnostics = (details, used, candidateDetails = candidates) => ({
      version: CONTEXT_VERSION, policy: { id: policy }, representation, counter: COUNTER, items: details.items,
      budget: { ...budget, used }, omitted: { ...details.omitted, unavailable }, dedup: details.dedup,
      stops: details.stops, trace: details.trace, coverage: { raw: rawCoverage }, candidates: candidateDetails,
      ...(ledgerDetails && Object.keys(ledgerDetails).length && { ledger: ledgerDetails }),
    });
    /** @type {PackOptions} */
    const packing = { budget, policy,
      representation: representation === COMPACT_CONTEXT_REPRESENTATION ? COMPACT_MEMORY_REPRESENTATION : representation,
      includeCompactItemRank, compactOrder, includeLinkedCards, now, deadline, reserveOmissions: includeCardFetchRefs,
      format, count: text => counter.count(text), repeatable,
      compactBlockParts: compact ? compactBlockParts : undefined,
      fitsBytes(assembly, text, details, selected) {
        // Bound the mutable diagnostic scalars, including the final clock
        // reading. The snapshot is measured without signing a trial token.
        // Only a nonempty memory pack can run the optional ranking. Reserve
        // the longest marks on both channels in every byte trial for such a pack.
        const bounded = diagnostics(details, budget.maxTokens, selected.length ? boundedCandidates : candidates);
        // The counter bound and ref deltas belong to that same diagnostics projection.
        const padding = bounded.candidates === boundedCandidates ? cardPadding : undefined;
        const hasLinkedCards = compactRepresentation === COMPACT_CONTEXT_REPRESENTATION && selected.some(item => item.compact.type === "card");
        // Use the original byte allowance while fixing the memory pack.
        if (compact && !hasLinkedCards && !includeCardFetchRefs) bounded.representation = COMPACT_MEMORY_REPRESENTATION;
        bounded.omitted.oversized = unitCount;
        bounded.stops = { budget: false, items: false, deadline: false };
        bounded.trace = { timings: { assemblyMs: -0.0000010000000000000002 },
          counterCalls: pickBySession && padding ? sessionCounterBound :
            rawPacking || packing.ledger || hasLinkedCards || includeCardFetchRefs ? Number.MAX_SAFE_INTEGER : 2 + 3 * unitCount + 7 * amendmentTrials };
        const snapshotSize = !compact && selected.length
          ? Math.ceil(4 * bytes(JSON.stringify(evidence.payload(selected.map(item => item.evidence)))) / 3) + 44
          : 0;
        // Price linked trials with native refs and retain any larger legacy allowance.
        const trial = padding ? bounded : { ...bounded, items: bounded.items.map(item => ({ ...item, ref: legacyRef(item.ref) })) };
        let full = responseBytes({ metered: null, diagnostics: trial, snapshot: null }) - 8 +
          Math.max(bytes(JSON.stringify(assembly)), bytes(text) - blockOverhead) + (snapshotSize ? snapshotSize + 2 : 4);
        const representationGrowth = representation.length - bounded.representation.length;
        if (padding) {
          if (full + representationGrowth > MAX_BYTES) return false;
          full += padding(bounded.items);
        }
        // The final metering check measures the accepted pack with a null snapshot.
        if (compact && full <= MAX_BYTES) compactSnapshotRoom = MAX_BYTES - full - representationGrowth;
        return snapshotSize <= SNAPSHOT_LIMIT && full <= MAX_BYTES;
      } };
    /** @param {Projection} pack @param {AbortSignal | undefined} signal @param {LedgerCheck} [ledgerCheck]
     * @param {{ refs: readonly ContextReadRef[], qualified: number }} [notice] */
    function deliver(pack, signal, ledgerCheck, notice) {
      return evidence.deliver(pack.selected.map(item => item.evidence), rawPacking ? rawRead.turns : [], signal, ledgerCheck, notice);
    }
    function packEvidence() {
      let packed = rawPacking ? packRawContext(prepared, rawRead, readSet, candidate.query, packing, meter(packing)) : null;
      if (!packed) {
        if (rawPacking) rawCoverage = "partial";
        rawPacking = false;
        packed = packContext(prepared, packing, meter(packing));
      }
      packed.diagnostics.stops.deadline ||= now() >= deadline;
      return packed;
    }
    /** @param {ReturnType<typeof packEvidence>} packed @param {string | null} snapshot */
    function response(packed, snapshot) {
      return { assembly: packed.value, diagnostics: diagnostics(packed.diagnostics, packed.used, readCandidates), snapshot };
    }
    async function finishOrdinary() {
      let packed = packEvidence();
      const memoryPack = packed;
      /** @type {ContextReadRef[]} */
      const qualifiedCards = [];
      const linkedMeter = includeCardFetchRefs ? meter(packing) : undefined;
      const issue = includeCardFetchRefs ? { nowMs: () => clock.nowMs(), qualified(/** @type {ContextReadRef} */ ref) { qualifiedCards.push(ref); } } : undefined;
      const deliveredMemories = memoryPack.selected.length;
      const { depths, omitted } = coverage;
      const memoryOmitted = items.length > deliveredMemories || (omitted.horizon ?? 0) > 0 ||
        ((omitted.lexical ?? 0) > 0 && depths.lexical + (omitted.lexical ?? 0) > deliveredMemories) ||
        (channels.semantic.state === "ready" && (omitted.semantic ?? 0) > 0 &&
          depths.semantic + (omitted.semantic ?? 0) > deliveredMemories);
      function settle(cardsOmitted = qualifiedCards.length > packed.selected.length - deliveredMemories) {
        if (!linkedMeter) return;
        const omittedItems = memoryOmitted || cardsOmitted;
        const memoryValue = withOmissions(memoryPack.value, omittedItems);
        const used = linkedMeter.tokens(linkedMeter.block(memoryValue, memoryPack.details), linkedMeter.countBlock);
        const value = withOmissions(packed.value, omittedItems);
        const text = linkedMeter.block(value, packed.details);
        if (used > budget.maxTokens || !packing.fitsBytes(value, text, packed.diagnostics, packed.selected, used)) {
          throw new CoreError("context_item_too_large");
        }
        packed = { ...packed, value, used };
      }
      function dropCardsAfterDeadline() {
        if (!includeCardFetchRefs || packed.selected.length === deliveredMemories || now() < deadline) return false;
        packed = memoryPack;
        markCardTimeout();
        packed.diagnostics.stops.deadline = true;
        settle();
        return true;
      }
      let signal = options.signal;
      if (includeLinkedCards && deliveredMemories && !signal?.aborted) {
        const memorySnapshotRoom = compactSnapshotRoom;
        const active = () => {
          if (now() >= deadline || signal?.aborted) throw stopLinkedCards;
        };
        try {
          let rankedCards;
          // Entry and in-flight expiry must set the same stop and coverage flags.
          active();
          if (pickBySession && typeof storage.documentCards?.cardsForMemorySessions === "function") {
            const ranking = await find(readSet, { ...candidate, types: ["memory", "card"] },
              { ...options, deadlineAtMs: deadline }, embedding, false, CONTEXT_HORIZON).catch(error => {
                // The mixed ranking is optional card work. An index that cannot serve it leaves the Memory pack as delivered.
                throw error instanceof CoreError && (error.code === "index_unavailable" || error.code === "evidence_unavailable") &&
                  now() < deadline && !signal?.aborted ? skipLinkedCards : error;
              });
            if (ranking.result.coverage.status === "partial") {
              const { lexical, semantic } = ranking.result.channels;
              const cause = lexical.causes.includes("timeout") ? "timeout" :
                lexical.causes.includes("card_index_rebuilding") ? "card_index_rebuilding" : undefined;
              readCandidates = partialCandidates(withCause(channels.lexical, cause), semantic.causes.includes("timeout"));
            }
            active();
            rankedCards = ranking.result.items.flatMap(({ ref }) => ref.type === "card" ? [ref] : []);
          }
          const memoryRefs = pickBySession ? packed.details.map(({ ref }) => ref)
            : packed.selected.map(item => item.evidence.item.ref);
          const linkedCards = await evidence.prepareLinkedCards(memoryRefs, active, issue, rankedCards);
          active();
          if (linkedCards?.length) {
            const withCards = packLinkedCards(packed, linkedCards, readSet, candidate.query, packing,
              linkedMeter ?? meter(packing), active, issue && (accepted => memoryOmitted || qualifiedCards.length > accepted));
            active();
            packed = withCards;
          }
        } catch (error) {
          const skipped = error === skipLinkedCards;
          if (!skipped && (hostedReadFailed(error) || error !== stopLinkedCards && now() < deadline && !signal?.aborted)) throw error;
          if (skipped) readCandidates = partialCandidates(withCause(channels.lexical, "unavailable"));
          else markCardTimeout();
          compactSnapshotRoom = memorySnapshotRoom;
          if (!skipped && includeCardFetchRefs && now() >= deadline) packed.diagnostics.stops.deadline = true;
          // Cancellation of optional card work leaves the fixed memory delivery in place.
          if (signal?.aborted) signal = undefined;
        }
      }
      /** Deliver, keeping a card-only omission notice only while the delivery snapshot still qualifies an omitted card.
       * @param {AbortSignal | undefined} signal */
      async function deliverLinked(signal) {
        const delivered = new Set(packed.selected.flatMap(({ evidence: { item } }) => item.type === "card" ? [assemblyRefKey(item.ref)] : []));
        const refs = memoryOmitted ? [] : qualifiedCards.filter(ref => !delivered.has(assemblyRefKey(ref)));
        const notice = refs.length ? { refs, qualified: refs.length } : undefined;
        const snapshot = await deliver(packed, signal, undefined, notice);
        if (notice?.qualified === 0) settle(false);
        return snapshot;
      }
      if (!dropCardsAfterDeadline()) {
        settle();
        // Final formatting and counting can exhaust the card budget. Do not
        // require a fresh delivery witness for cards we already have to drop.
        dropCardsAfterDeadline();
      }
      let snapshot = await deliverLinked(signal);
      if (dropCardsAfterDeadline()) snapshot = await deliverLinked(signal);
      if (snapshot === undefined) {
        rawCoverage = "partial";
        rawPacking = false;
        packed = packEvidence();
        snapshot = await deliver(packed, signal);
      }
      if (includeLinkedCards && compactOrder === "rank") packed = (linkedMeter ?? meter(packing)).rankCompact(packed);
      // Finish all delivery and deadline checks before trying optional swaps.
      if (documentCardBody === "whole" && linkedMeter && !hostedRead && packed.selected.length > deliveredMemories) {
        const room = compactSnapshotRoom;
        const expanded = expandLinkedCards(packed, packing, linkedMeter, (...args) => {
          // Only a successful check of the actual response may update snapshot room.
          const acceptedRoom = compactSnapshotRoom;
          const fits = packing.fitsBytes(...args);
          compactSnapshotRoom = acceptedRoom;
          return fits;
        });
        if (expanded === packed) compactSnapshotRoom = room;
        packed = expanded;
      }
      // A quoted snapshot replaces the four bytes of the null placeholder.
      return { packed, snapshot: typeof snapshot === "string" &&
        (!compact || snapshot.length - 2 <= compactSnapshotRoom) ? snapshot : null };
    }
    // Complete all ordinary validation before optional ledger work can use the
    // deadline or hold a serialized reader.
    const { packed: ordinaryPack, snapshot } = await finishOrdinary().catch(error => {
      if (ledgerRequest && !expectedRolling && staleSnapshot(error)) throw refreshAssembly;
      throw error;
    });
    const ordinary = response(ordinaryPack, snapshot);
    if (!ledgerRequest) return ordinary;
    const ordinaryHasRaw = rawPacking;
    const ordinaryFence = {
      selected: ordinaryPack.selected.map(item => item.evidence),
      rawTurns: ordinaryHasRaw ? rawRead.turns : [],
      current: true,
    };
    /** @param {ContextLedgerDiagnostics} counts
     * @param {NonNullable<ContextLedgerDiagnostics["ledger_digest_error"]>} errors */
    function fallback(counts, errors) {
      if (!ordinaryFence.current) throw new CoreError("snapshot_stale");
      return withDiagnostics(ordinary, counts, errors);
    }
    // The ordinary pack establishes whether this read can deliver a ranked item.
    const rankedType = ordinary.assembly.items.some(item => "ref" in item && typeof item.ref === "object" && item.ref.type === "memory") ? "memory" :
      ordinary.assembly.items.some(item => "ref" in item && typeof item.ref === "object" && item.ref.type === "card") ? "card" : undefined;
    /** @type {RollingWitness | undefined} */
    let refreshRolling;
    let scannedLedger = false;
    const enriched = await beforeLedgerDeadline(now, deadline, options.signal, hostedRead, async active => {
      /** @type {NonNullable<ContextLedgerDiagnostics["ledger_digest_error"]>} */
      const errors = {};
      /** @param {ContextLedgerErrorStage} stage */
      const onError = stage => { errors[stage] = (errors[stage] ?? 0) + 1; };
      /** @type {ContextLedgerDiagnostics} */
      let counts = {};
      const attempt = { active, onError, onScan() { scannedLedger = true; }, ordinary: ordinaryFence };
      const ledger = await evidence.prepareLedger(attempt, expectedRolling === undefined).catch(error => {
        if (hostedReadFailed(error)) throw error;
        active();
        if (!staleSnapshot(error)) onError("snapshot");
        return null;
      });
      active();
      if (!ledger) {
        if (expectedRolling) counts.ledger_digest_omitted = 1;
        else if (scannedLedger && !Object.keys(errors).length) counts.ledger_digest_empty = 1;
        return fallback(counts, errors);
      }
      const { rolling, calendar: comparison } = ledger;
      /** @param {LedgerSelection} [selection] */
      function rollingWitness(selection) {
        if (!selection) return rolling.project(rolling.lines, false).witness();
        const keys = new Set(selection.keys);
        const lines = rolling.lines.filter(line => keys.has(line.key));
        if (lines.length === keys.size) return rolling.project(lines, selection.trimmed).witness();
      }
      if (expectedRolling && rollingWitness(expectedRolling.selection) !== expectedRolling.witness) {
        return fallback({ ledger_digest_omitted: 1 }, errors);
      }
      /** @param {LedgerReading} reading @param {boolean} calendar */
      async function tryReading(reading, calendar) {
        active();
        counts = {};
        let counterCalls = 0;
        const count = packing.count;
        const countLedger = (/** @type {string} */ text) => { counterCalls++; return count(text); };
        const fitted = fitLedgerDigest(reading, budget.maxTokens, meter({ ...packing, count: countLedger }), active, counts, value => {
          if (rankedType && budget.maxItems === 1) return;
          rawCoverage = ordinary.diagnostics.coverage.raw;
          rawPacking = ordinaryHasRaw;
          packing.ledger = value;
          packing.count = countLedger;
          ledgerDetails = { ...counts, ...(Object.keys(errors).length && { ledger_digest_error: errors }) };
          try {
            const packed = packEvidence();
            if (ordinaryHasRaw && !rawPacking) return;
            if (rankedType && !packed.value.items.some(item => "ref" in item && typeof item.ref === "object" && item.ref.type === rankedType)) return;
            return packed;
          } catch (error) {
            if (!(error instanceof CoreError) || error.code !== "context_item_too_large") throw error;
          } finally {
            packing.ledger = undefined;
            packing.count = count;
            ledgerDetails = undefined;
          }
        });
        if (!fitted) return;
        const { packed, witness, selection } = fitted;
        packed.diagnostics.trace.counterCalls = counterCalls;
        const snapshot = await deliver(packed, options.signal, { witness, selection, calendar, ...attempt }).catch(error => {
          if (hostedReadFailed(error)) throw error;
          if (staleSnapshot(error)) {
            if (expectedRolling) throw error;
            refreshRolling = calendar
              ? { witness: rolling.project(rolling.lines, false).witness() }
              : { witness, selection };
          } else {
            active();
            onError("snapshot");
          }
        });
        active();
        if (typeof snapshot === "string" || snapshot === null) return response(packed, snapshot);
        counts.ledger_digest_omitted = 1;
      }
      const combined = comparison ? await tryReading(comparison, true) : undefined;
      const result = combined ?? (refreshRolling === undefined ? await tryReading(rolling, false) : undefined);
      if (refreshRolling !== undefined) return;
      return result ? withDiagnostics(result, counts, errors) : fallback(counts, errors);
    });
    if (options.signal?.aborted) throw new CoreError("snapshot_stale");
    // A stale ranked item or generation can invalidate the pack independently
    // of the ledger. Refresh ranked evidence once and require the rolling witness.
    if (refreshRolling !== undefined && now() < deadline) {
      return assemble(readSet, input, options, deadline, true, embedding, overlappingRaw,
        { ...refreshRolling, asOfMs: ledgerRequest.asOfMs, candidates: found });
    }
    return enriched ?? fallback(scannedLedger ? { ledger_digest_omitted: 1 } : {}, {});
  }
  const run = entry(async (/** @type {ContextReadSet} */ value,
    /** @type {ReadContextInput | ReadCompactContextInput | ReadCompactContextV2Input} */ request,
    /** @type {CallOptions} */ options) => {
    const readSet = contextReadSet(value);
    const input = readInput(request, compactMaxItems, hostedRead);
    const started = now();
    const deadline = Math.min(started + input.candidate.deadlineMs, options.deadlineAtMs ?? Infinity);
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const call = { signal, deadlineAtMs: deadline };
    try {
      const earlyEmbedding = !signal.aborted && started < deadline
        ? startEmbedding?.(readSet, input.candidate, call) : undefined;
      const embedding = earlyEmbedding ?? {};
      const overlappingRaw = earlyEmbedding && input.representation !== COMPACT_MEMORY_REPRESENTATION &&
        input.representation !== COMPACT_CONTEXT_REPRESENTATION ? { started } : undefined;
      const result = await assemble(readSet, input, call, deadline, true, embedding, overlappingRaw).catch(error => {
        if (error !== refreshAssembly) throw error;
        return assemble(readSet, input, call, deadline, false, embedding, overlappingRaw);
      });
      if (hostedRead && signal.aborted && !("refused" in result)) throw new CoreError("index_unavailable");
      if ("refused" in result) return { ...result, deadline, callerSignal: options.signal };
      return result;
    } catch (error) {
      if (hostedRead && signal.aborted) throw new CoreError("index_unavailable");
      throw error;
    } finally {
      controller.abort();
    }
  }, undefined, snapshotContextCall);
  /** @param {ContextReadSet} readSet @param {ReadContextInput | ReadCompactContextInput | ReadCompactContextV2Input} request
   * @param {CallOptions} options */
  async function readContext(readSet, request, options = {}) {
    const result = await run(readSet, request, options);
    if ("refused" in result) {
      if (result.refused.retryable && (result.callerSignal?.aborted || now() >= result.deadline)) {
        Object.assign(result.refused, { retryable: false });
      }
      throw result.refused;
    }
    return result;
  }
  return /** @type {NonNullable<MemoryService["readContext"]>} */ (readContext);
}

/**
 * @param {{ assembly: Projection["value"], diagnostics: AssemblyDiagnostics, snapshot: string | null }} result
 * @param {ContextLedgerDiagnostics} counts
 * @param {NonNullable<ContextLedgerDiagnostics["ledger_digest_error"]>} errors
 */
function withDiagnostics(result, counts, errors) {
  if (Object.keys(errors).length) counts.ledger_digest_error = errors;
  if (!Object.keys(counts).length) return result;
  return { ...result, diagnostics: { ...result.diagnostics, ledger: counts } };
}
