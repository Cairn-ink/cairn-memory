import {
  allDigests, CONTAINMENT_THRESHOLD, coreDigest, coreFingerprintLabels, legacyExactMac, redactCore,
} from "../../core/src/index.mjs";
import { RAW_MESSAGE_MAX_UNITS } from "../../core/src/routing/card.mjs";
import { sha256Hex, shingleGrams, signShingleGrams, textVariants } from "../../core/src/privacy/fingerprint.mjs";
import { MAX_BOUNDARY_SIGNATURES, sentencesOf } from "../../core/src/privacy/legacy-passages.mjs";
import { normalizeForHash, prepareCoreText } from "../../core/src/privacy/text.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";

/** @import { FingerprintKey, FingerprintLabels, StoredFact, TextDigest } from "../../core/src/index.mjs" */
/** @import { ForgetFactTexts } from "../../core/src/ports/privacy.d.ts" */
/** @typedef {ReturnType<typeof createRawScanFingerprints>} RawScanFingerprints */
/** @typedef {ReturnType<typeof createRawFingerprintMemo>} RawFingerprintMemo */
/** @typedef {Promise<TextDigest | TextDigest[] | string | string[]>} FingerprintResult */

const MAX_FINGERPRINT_ENTRIES = 4_096;
const MAX_FINGERPRINT_UTF16 = 1_048_576;
const MAX_SCAN_FINGERPRINT_UTF16 = 12 * MAX_FINGERPRINT_UTF16;

/** @param {readonly StoredFact[]} facts @param {readonly FingerprintKey[]} keys
 * @param {ForgetFactTexts} texts */
export async function verifyForgetGrams(facts, keys, texts) {
  const first = facts[0]?.fact;
  if (first?.kind !== "text") return undefined;
  const key = keys.find(({ id }) => id === first.text.keyId);
  // An ID shared by different signers cannot prove coverage for every comparison.
  if (!key || keys.some(candidate => candidate.id === key.id && candidate.signingKey !== key.signingKey)) return undefined;

  /** @type {Map<string, string>} */
  const macByGram = new Map();
  try {
    for (const { fact, factId } of facts) {
      const text = factId === undefined ? undefined : texts.get(factId);
      if (typeof text !== "string" || fact.kind !== "text" || fact.origin !== "forget" || fact.mode !== "full" ||
          fact.text.keyId !== key.id || !Array.isArray(fact.text.shingles)) return undefined;

      /** @type {Set<string>} */
      const grams = new Set();
      const spellings = new Set(textVariants(text, prepareCoreText(text)).map(([spelling]) => normalizeForHash(spelling)));
      // Rows build grams from well-formed text, so lone surrogates become U+FFFD on both sides.
      for (const spelling of spellings) {
        for (const gram of shingleGrams(/** @type {string & {toWellFormed(): string}} */ (spelling).toWellFormed())) {
          grams.add(gram);
        }
      }
      const unsigned = [...grams].filter(gram => !macByGram.has(gram));
      const signed = await signShingleGrams(unsigned, key, coreFingerprintLabels);
      for (const [index, gram] of unsigned.entries()) macByGram.set(gram, signed[index]);
      const covered = new Set([...grams].map(gram => macByGram.get(gram)));
      if (!fact.text.shingles.every(shingle => covered.has(shingle))) return undefined;
    }
  } catch {
    return undefined;
  }
  return new Set(macByGram.keys());
}

/** Whether a text can be the one that these grams were made from.
 * @param {string} text @param {ReadonlySet<string>} grams */
export function startsLike(text, grams) {
  return textVariants(text, prepareCoreText(text)).some(([spelling]) => {
    const start = Array.from(/** @type {string & {toWellFormed(): string}} */ (normalizeForHash(spelling)).toWellFormed()).slice(0, 4);
    return start.length < 4 || grams.has(start.join(""));
  });
}

/** The letters and digits of a text, without case and accents. Every spelling that is compared keeps them in this order, if
 * nothing in it is masked. @param {string} text */
export function lettersOf(text) {
  return text.normalize("NFKD").toLowerCase().replaceAll("ς", "σ").replace(/[^\p{L}\p{N}]+/gu, "");
}

// The sentences of a message are compared in up to three spellings.
const SENTENCE_SPELLINGS = 3;

/** Makes a check that tells whether a message is about something else than these forgotten texts, so that a forget needs no
 * fingerprints of it. Such a message
 * - does not have all letters of a text in one piece, so no digest of it or of its sentences can match,
 * - has too few grams of the texts for the containment rule,
 * - has nothing masked, and so few sentences that comparing them all would have come to an end.
 * Every other message has to be compared. Undefined, so that all are compared, if a text has no letters or grams, repeated
 * grams, something masked or in brackets, or starts like a labelled digest, or if its fact has evidence that does not come from
 * this text and this key.
 * @param {readonly StoredFact[]} facts @param {readonly FingerprintKey[]} keys @param {ForgetFactTexts} texts
 * @param {ReadonlySet<string>} grams What `verifyForgetGrams` returned for the same facts, keys and texts.
 * @returns {Promise<((content: string) => boolean) | undefined>} */
export async function createUnrelatedCheck(facts, keys, texts, grams) {
  /** @type {string[]} */
  const wanted = [];
  let fewestGrams = Infinity;
  // The provider may list a key twice, and each entry takes its share of the limit.
  const comparisons = SENTENCE_SPELLINGS * keys.length;
  try {
    for (const { fact, factId } of facts) {
      const text = factId === undefined ? undefined : texts.get(factId);
      if (text === undefined || fact.kind !== "text" || fact.text.maskedSpans !== undefined || !fact.text.shingles?.length ||
          new Set(fact.text.shingles).size !== fact.text.shingles.length) return undefined;
      const key = keys.find(({ id }) => id === fact.text.keyId);
      const letters = lettersOf(text);
      const spellings = new Set([text, ...textVariants(text, prepareCoreText(text)).map(([spelling]) => spelling)].map(normalizeForHash));
      if (!key || !letters || [...spellings].some(spelling => /[[\]]/u.test(spelling) ||
          spelling.startsWith(coreFingerprintLabels.legacyExactPrefix))) return undefined;
      const digests = [...await allDigests(text), await coreDigest(text, key)].map(({ value }) => value);
      for (const spelling of spellings) {
        digests.push(await sha256Hex(spelling), await legacyExactMac(spelling, key, coreFingerprintLabels),
          await legacyExactMac(spelling, key, HOSTED_FINGERPRINT_LABELS));
      }
      if (!fact.text.digests.every(({ value }) => digests.includes(value))) return undefined;
      wanted.push(letters);
      fewestGrams = Math.min(fewestGrams, fact.text.shingles.length);
    }
  } catch {
    return undefined;
  }

  /** Whether comparing the runs of sentences comes to an end before its limit. @param {string} content @param {string} plain */
  function comparesAllSentences(content, plain) {
    // A mark can end two sentences, if a quote closes after it.
    const most = 2 * (plain.match(/[.!?。\r\n\u2028\u2029]/gu)?.length ?? 0) + 1;
    if (comparisons * most * (most + 1) / 2 <= MAX_BOUNDARY_SIGNATURES) return true;
    // A fullwidth period ends a sentence in some spellings only.
    const sentences = content.includes("．") ? null : sentencesOf(plain);
    if (!sentences) return false;
    // Only runs that start with a gram of a text are tried. The gram of a short sentence goes on in the next one.
    let joined = "";
    const offsets = sentences.map(({ text, spaceBefore }) => {
      if (joined && spaceBefore) joined += " ";
      joined += text;
      return joined.length - text.length;
    });
    const starts = offsets.filter(offset => grams.has(Array.from(joined.slice(offset, offset + 8)).slice(0, 4).join(""))).length;
    return comparisons * starts * sentences.length <= MAX_BOUNDARY_SIGNATURES;
  }

  return content => {
    if (content.length > RAW_MESSAGE_MAX_UNITS || /[\0\p{Surrogate}]/u.test(content)) return false;
    const normalized = normalizeForHash(content);
    if (/\[redacted\]|core-exact:/u.test(normalized)) return false;
    // All spellings have to be this text. A mask changes the characters beside it, and the core policy finds every secret that the
    // earlier ones find. For a few characters, the order of the steps matters, or lowercase is not the last form.
    if (redactCore(content) !== content || normalizeForHash(prepareCoreText(content)) !== normalized ||
        normalizeForHash(normalized) !== normalized) return false;
    if (shingleGrams(normalized, grams).size >= fewestGrams * CONTAINMENT_THRESHOLD - 1e-9) return false;
    const letters = lettersOf(content);
    return !wanted.some(forgotten => letters.includes(forgotten)) && comparesAllSentences(content, content.normalize("NFKC"));
  };
}

/** @param {string} content @param {(grams?: ReadonlySet<string>) => number} gramDomain
 * @param {(units: number) => boolean} [reserve] @param {ReadonlySet<string>} [defaultGrams] */
function rowFingerprints(content, gramDomain, reserve, defaultGrams) {
  /** @type {Map<string, FingerprintResult>} */
  const unkeyed = new Map();
  /** @type {Map<CryptoKey, Map<string, FingerprintResult>>} */
  const byKey = new Map();
  let entries = 0;
  let units = content.length;

  /** @template {TextDigest | TextDigest[] | string | string[]} T
   * @param {Map<string, FingerprintResult>} cache @param {string} input
   * @param {() => {result: Promise<T>, resultUnits: number}} compute */
  function remember(cache, input, compute) {
    const cached = cache.get(input);
    if (cached) return /** @type {Promise<T>} */ (cached);
    const { result, resultUnits } = compute();
    const cost = input.length + resultUnits + 64;
    if (entries < MAX_FINGERPRINT_ENTRIES && units + cost <= MAX_FINGERPRINT_UTF16 && (reserve?.(cost) ?? true)) {
      // The denial scan can leave other spellings in flight when one fails.
      void result.then(() => cache.set(input, result), () => {});
      entries++;
      units += cost;
    }
    return result;
  }

  /** @param {FingerprintKey} key */
  function forKey(key) {
    const signer = key.signingKey;
    let cache = byKey.get(signer);
    if (!cache) {
      cache = new Map();
      if (byKey.size < MAX_FINGERPRINT_ENTRIES && units + 64 <= MAX_FINGERPRINT_UTF16 && (reserve?.(64) ?? true)) {
        byKey.set(signer, cache);
        units += 64;
      }
    }
    return cache;
  }

  return {
    aliases: () => remember(unkeyed, "aliases", () => ({ result: allDigests(content), resultUnits: 384 })),
    /** @param {string} variant */
    hostedSha: variant => remember(unkeyed, `hosted:${variant}`, () => ({ result: sha256Hex(variant), resultUnits: 64 })),
    /** @param {FingerprintKey} key */
    core: key => remember(forKey(key), `core:${key.id}`, () => ({ result: coreDigest(content, key), resultUnits: 128 })),
    /** @param {string} text @param {FingerprintKey} key @param {FingerprintLabels} labels */
    legacyExact: (text, key, labels) => remember(forKey(key), `exact:${labels.legacyExactPrefix}${normalizeForHash(text)}`,
      () => ({ result: legacyExactMac(text, key, labels), resultUnits: 64 })),
    /** @param {string} normalized @param {FingerprintKey} key @param {FingerprintLabels} labels
     * @param {ReadonlySet<string>} [grams] */
    shingles(normalized, key, labels, grams = defaultGrams) {
      // Shingle MACs use the signing key directly. Only the legacy exact MAC uses a label prefix.
      return remember(forKey(key), `shingles:${gramDomain(grams)}:${normalized}`, () => {
        const selected = shingleGrams(normalized, grams);
        return { result: signShingleGrams(selected, key, labels), resultUnits: 64 * selected.size };
      });
    },
  };
}

/** @param {string} normalized @param {FingerprintKey} key @param {FingerprintLabels} labels
 * @param {ReadonlySet<string>} grams */
export function signFilteredShingles(normalized, key, labels, grams) {
  return signShingleGrams(shingleGrams(normalized, grams), key, labels);
}

/** Give independently verified filters the same domain when they cover the same grams. */
function gramDomains() {
  /** @type {WeakMap<ReadonlySet<string>, number>} */
  const domains = new WeakMap();
  /** @type {ReadonlySet<string> | undefined} */
  let first;
  let next = 1;
  return (/** @type {ReadonlySet<string> | undefined} */ grams) => {
    if (!grams) return 0;
    const known = domains.get(grams);
    if (known !== undefined) return known;
    first ??= grams;
    const id = first === grams || (first.size === grams.size && [...grams].every(gram => first?.has(gram))) ? 1 : ++next;
    domains.set(grams, id);
    return id;
  };
}

export function createRawFingerprintMemo() {
  /** @type {Map<string, ReturnType<typeof rowFingerprints>>} */
  const rows = new Map();
  const domain = gramDomains();
  let reserved = 0;
  /** @param {number} cost */
  const reserve = cost => {
    if (reserved + cost > MAX_SCAN_FINGERPRINT_UTF16) return false;
    reserved += cost;
    return true;
  };
  // Large scans keep making progress with the same one-row budget used by a standalone purge.
  const oneRow = createRawScanFingerprints();
  return (/** @type {string} */ content) => {
    const known = rows.get(content);
    if (known) return known;
    if (rows.size >= MAX_FINGERPRINT_ENTRIES || content.length > MAX_FINGERPRINT_UTF16 ||
        !reserve(content.length + 128)) return oneRow(content);
    const row = rowFingerprints(content, domain, reserve);
    rows.set(content, row);
    return row;
  };
}

/** @param {ReadonlySet<string>} [grams] */
export function createRawScanFingerprints(grams) {
  const domain = gramDomains();
  /** @type {string | undefined} */
  let lastContent;
  /** @type {ReturnType<typeof rowFingerprints> | undefined} */
  let last;
  return (/** @type {string} */ content) => {
    if (last && content === lastContent) return last;
    const fingerprints = rowFingerprints(content, domain, undefined, grams);
    // The match and denial checks are consecutive. Keep at most one row's evidence.
    lastContent = content.length <= MAX_FINGERPRINT_UTF16 ? content : undefined;
    last = lastContent === undefined ? undefined : fingerprints;
    return fingerprints;
  };
}
