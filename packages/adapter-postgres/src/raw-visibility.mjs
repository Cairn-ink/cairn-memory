import { createCaptureProofs, readLineageFence } from "./capture-source.mjs";
import { rawCorrectionAddress, visibleRawCorrection } from "../../core/src/service/raw-correction-verdict.mjs";
import { readPostgresCorrectionHistory } from "./raw-corrections.mjs";
import { createMaskedRawRead } from "./masked-judgment.mjs";
import { isRegroupMaskMiss } from "./regroup-mask-cache.mjs";
import { rawFactVerdict } from "./raw-fact-verdict.mjs";
import { inputText, invalid } from "./memory-input.mjs";
import { readVisibilityFacts } from "./memory-visibility.mjs";

/** @import { FingerprintKey, StoredFact } from "../../core/src/index.mjs" */
/** @import { RawSegment, Scope } from "../../core/src/ports/index.d.ts" */
/** @import { RawFactVerdictOptions, RawMaskQueue } from "./raw-fact-verdict.mjs" */
/** @import { Query } from "./memory-rows.mjs" */
/** @typedef {import("./raw-fact-verdict.mjs").RawReadOptions} RawReadOptions */
/** @typedef {{ queueMaskCheck?: RawMaskQueue }} RawVisibilityCheck */

/** @param {Scope} scope @param {readonly StoredFact[]} facts @param {RawFactVerdictOptions} options */
export function createRawFactVerdict(scope, facts, options) {
  return rawFactVerdict(scope, facts, options);
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts
 * @param {Pick<RawFactVerdictOptions, "hashSessionKey" | "fingerprintKeys">} options */
export function createRetainedReceiptVerdict(scope, facts, { hashSessionKey, fingerprintKeys }) {
  const maskedRead = createMaskedRawRead(scope, facts);
  // A SHA miss cannot clear a receipt if another digest domain was never compared.
  const verdict = rawFactVerdict(scope, facts, { hashSessionKey, fingerprintKeys, maskedRead, requireDigestKeys: true });
  return {
    hasMaskedFacts: maskedRead !== undefined,
    /** @param {Parameters<typeof verdict>[0]} segment */
    async visible(segment) { return await verdict(segment) === "visible"; },
  };
}

/** @typedef {{ masked: boolean, deferrable: boolean }} RawVisibilityMode */
/** Every read: original lanes plus the masked lane, applied immediately. */
const READ = Object.freeze({ masked: true, deferrable: false });
/** Card source evidence: a visible original verdict may hand its masked check to the caller's queue. */
const DEFERRED_READ = Object.freeze({ masked: true, deferrable: true });
/** Write admission: original spellings only (07 R3). */
const ORIGINAL_ONLY = Object.freeze({ masked: false, deferrable: false });

/**
 * Only the four named options are read, so a forwarded options object cannot change the mode.
 * @param {RawReadOptions} options @param {RawVisibilityMode} mode
 */
function rawVisibilityReader({ lineageSecret, hashSessionKey, fingerprintKeys, onLineageOverflow }, { masked, deferrable }) {
  if (!inputText(lineageSecret)) invalid();
  const captureProofs = createCaptureProofs(lineageSecret);
  /** @param {Query} query @param {string} owner @param {string[] | null} clients
   * @param {Pick<RawReadOptions, "hashSessionKey" | "fingerprintKeys"> & {facts: StoredFact[], regroupCache?: import("./regroup-mask-cache.mjs").RegroupMaskCache}} [request] */
  return async function rawVisibility(query, owner, clients, request) {
    const scope = { owner, namespace: null };
    const sessionHash = request?.hashSessionKey ?? hashSessionKey;
    const facts = request?.facts ?? (await readVisibilityFacts(query, owner, { rawSpans: true }))
      .filter(({ fact }) => fact.namespace == null);
    const sessionFacts = facts.flatMap(({ fact }) => fact.kind === "session" ? [fact.session] : []);
    const { sessions, withheldClients, overflowSessions } =
      await readLineageFence(query, owner, clients, captureProofs, sessionFacts, sessionHash);
    if (overflowSessions) onLineageOverflow?.(overflowSessions);
    const maskedRead = masked ? createMaskedRawRead(scope, facts, deferrable ? request?.regroupCache : undefined) : undefined;
    /** @type {Promise<readonly FingerprintKey[]> | undefined} */
    let keys;
    const ownerKeys = () => keys ??= Promise.resolve().then(() => (request?.fingerprintKeys ?? fingerprintKeys)?.(owner) ?? []);
    const verdict = createRawFactVerdict(scope, facts, { hashSessionKey: sessionHash, fingerprintKeys: ownerKeys, maskedRead,
      regroupCache: deferrable ? request?.regroupCache : undefined });
    /** @param {RawVisibilityCheck} [options] */
    const queueOf = options => deferrable ? options?.queueMaskCheck : undefined;

    return {
      sessions: JSON.stringify(sessions),
      withheldClients,
      /** @param {Omit<RawSegment, "score">} segment @param {RawVisibilityCheck} [options] */
      async visible(segment, options) { return await verdict(segment, false, false, queueOf(options)) === "visible"; },
      /** @param {readonly RawSegment[]} segments @param {RawVisibilityCheck} [options] */
      async visibleBatch(segments, options) {
        const originals = [];
        const queue = queueOf(options);
        for (const segment of segments) {
          if (await verdict(segment, false, false, queue) === "visible") originals.push(segment);
        }
        if (!masked || !facts.some(({ fact }) => fact.kind === "text")) return originals;
        const result = [];
        for (let start = 0; start < originals.length; start += 200) {
          const batch = originals.slice(start, start + 200);
          const histories = await readPostgresCorrectionHistory(query, scope, batch.map(rawCorrectionAddress));
          for (const [i, segment] of batch.entries()) {
            const history = histories[i];
            if (!history) continue;
            if (await visibleRawCorrection(segment, history,
              async row => await verdict(row, false, false, queue) === "visible")) result.push(segment);
          }
        }
        return result;
      },
      /** The masked lane alone for stored text a read delivers standalone, such as a correction's replacement.
       * @param {readonly string[]} texts */
      async maskedClear(texts) {
        if (!maskedRead) return true;
        try {
          const loaded = await ownerKeys();
          for (const text of texts) if (await maskedRead(text, loaded) !== "clear") return false;
          return true;
        } catch (error) {
          if (isRegroupMaskMiss(error)) throw error;
          return false;
        }
      },
    };
  };
}

/** Read visibility for every delivery read. Masking is always on and is never postponed.
 * @param {RawReadOptions} options */
export function createRawVisibility(options) {
  return rawVisibilityReader(options, READ);
}

/** Card source evidence only (document-card-visibility.mjs): the masked check can be queued for the card's source disposition.
 * @param {RawReadOptions} options */
export function createDeferredRawVisibility(options) {
  return rawVisibilityReader(options, DEFERRED_READ);
}

/** Write admission only (host-write-hooks.mjs captureSources, 07 R3): original spellings, no masked lane.
 * @param {RawReadOptions} options */
export function createOriginalRawVisibility(options) {
  return rawVisibilityReader(options, ORIGINAL_ONLY);
}
