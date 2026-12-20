import { allDigests, coreDigest, coreFingerprintLabels, legacyExactMac } from "../../core/src/index.mjs";
import { sha256Hex, shingleGrams, signShingleGrams, textVariants } from "../../core/src/privacy/fingerprint.mjs";
import { normalizeForHash, prepareCoreText } from "../../core/src/privacy/text.mjs";

/** @import { FingerprintKey, FingerprintLabels, StoredFact, TextDigest } from "../../core/src/index.mjs" */
/** @import { ForgetFactTexts } from "../../core/src/ports/privacy.d.ts" */
/** @typedef {ReturnType<typeof createRawScanFingerprints>} RawScanFingerprints */
/** @typedef {ReturnType<typeof createRawFingerprintMemo>} RawFingerprintMemo */
/** @typedef {Promise<TextDigest | TextDigest[] | string | string[]>} FingerprintResult */

const MAX_FINGERPRINT_ENTRIES = 4_096;
const MAX_FINGERPRINT_UTF16 = 1_048_576;
const MAX_SCAN_FINGERPRINT_UTF16 = 12 * MAX_FINGERPRINT_UTF16;

// Keep the successful signatures only for the lifetime of this scan's filter.
// Two filters with equal strings can belong to different signing keys.
/** @type {WeakMap<ReadonlySet<string>, {signer: CryptoKey, macs: ReadonlyMap<string, string>}>} */
const verifiedSignatures = new WeakMap();

/** @param {ReadonlySet<string> | undefined} grams */
export function verifiedForgetSignatures(grams) {
  return grams && verifiedSignatures.get(grams);
}

/** @param {readonly StoredFact[]} facts @param {readonly FingerprintKey[]} keys
 * @param {ForgetFactTexts} texts */
export async function verifyForgetGrams(facts, keys, texts) {
  const first = facts[0]?.fact;
  if (first?.kind !== "text") return undefined;
  const key = keys.find(({ id }) => id === first.text.keyId);
  // An ID shared by different signers cannot prove coverage for every comparison.
  if (!key) return undefined;
  const signer = key.signingKey;
  if (keys.some(candidate => candidate.id === key.id && candidate.signingKey !== signer)) return undefined;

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
      const signed = await signShingleGrams(unsigned, { id: key.id, signingKey: signer }, coreFingerprintLabels);
      for (const [index, gram] of unsigned.entries()) macByGram.set(gram, signed[index]);
      const covered = new Set([...grams].map(gram => macByGram.get(gram)));
      if (!fact.text.shingles.every(shingle => covered.has(shingle))) return undefined;
    }
  } catch {
    return undefined;
  }
  const filter = new Set(macByGram.keys());
  if (filter.size <= MAX_FINGERPRINT_ENTRIES) verifiedSignatures.set(filter, { signer, macs: macByGram });
  return filter;
}

/** @param {Set<string>} selected @param {FingerprintKey} key @param {FingerprintLabels} labels
 * @param {ReadonlySet<string>} [grams] */
function selectedSignatures(selected, key, labels, grams) {
  const verified = verifiedForgetSignatures(grams);
  if (verified && verified.signer === key.signingKey) {
    const values = [...selected].map(gram => verified.macs.get(gram));
    if (values.every(value => value !== undefined)) return Promise.resolve(values);
  }
  return signShingleGrams(selected, key, labels);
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
        return { result: selectedSignatures(selected, key, labels, grams), resultUnits: 64 * selected.size };
      });
    },
  };
}

/** @param {string} normalized @param {FingerprintKey} key @param {FingerprintLabels} labels
 * @param {ReadonlySet<string>} grams */
export function signFilteredShingles(normalized, key, labels, grams) {
  return selectedSignatures(shingleGrams(normalized, grams), key, labels, grams);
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
