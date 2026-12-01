import { allDigests, coreDigest, coreFingerprintLabels, legacyExactMac } from "../../core/src/index.mjs";
import { shingleGrams, signShingleGrams, textVariants } from "../../core/src/privacy/fingerprint.mjs";
import { normalizeForHash, prepareCoreText } from "../../core/src/privacy/text.mjs";

/** @import { FingerprintKey, FingerprintLabels, StoredFact, TextDigest } from "../../core/src/index.mjs" */
/** @import { ForgetFactTexts } from "../../core/src/ports/privacy.d.ts" */
/** @typedef {ReturnType<typeof createRawScanFingerprints>} RawScanFingerprints */

const MAX_FINGERPRINT_ENTRIES = 4_096;
const MAX_FINGERPRINT_UTF16 = 1_048_576;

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

/** @param {string} content @param {ReadonlySet<string>} grams */
function rowFingerprints(content, grams) {
  /** @type {Promise<TextDigest[]> | undefined} */
  let aliases;
  /** @type {Map<FingerprintKey, Map<string, Promise<TextDigest | string | string[]>>>} */
  const byKey = new Map();
  let entries = 0;
  let units = content.length;

  /** @template {TextDigest | string | string[]} T
   * @param {FingerprintKey} key @param {string} input @param {number} resultUnits @param {() => Promise<T>} compute */
  function remember(key, input, resultUnits, compute) {
    let keyed = byKey.get(key);
    const cached = keyed?.get(input);
    if (cached) return /** @type {Promise<T>} */ (cached);
    const result = compute();
    const cost = input.length + resultUnits;
    if (entries < MAX_FINGERPRINT_ENTRIES && units + cost <= MAX_FINGERPRINT_UTF16) {
      if (!keyed) byKey.set(key, keyed = new Map());
      keyed.set(input, result);
      entries++;
      units += cost;
    }
    return result;
  }

  return {
    aliases: () => aliases ??= allDigests(content),
    /** @param {FingerprintKey} key */
    core: key => remember(key, "core", 64, () => coreDigest(content, key)),
    /** @param {string} text @param {FingerprintKey} key @param {FingerprintLabels} labels */
    legacyExact: (text, key, labels) => remember(key, `exact:${labels.legacyExactPrefix}${normalizeForHash(text)}`,
      64, () => legacyExactMac(text, key, labels)),
    /** @param {string} normalized @param {FingerprintKey} key @param {FingerprintLabels} labels */
    shingles(normalized, key, labels) {
      // Shingle MACs use the signing key directly. Only the legacy exact MAC uses a label prefix.
      return remember(key, `shingles:${normalized}`, 64 * Math.min(grams.size, normalized.length),
        () => signFilteredShingles(normalized, key, labels, grams));
    },
  };
}

/** @param {string} normalized @param {FingerprintKey} key @param {FingerprintLabels} labels
 * @param {ReadonlySet<string>} grams */
export function signFilteredShingles(normalized, key, labels, grams) {
  return signShingleGrams(shingleGrams(normalized, grams), key, labels);
}

/** @param {ReadonlySet<string>} grams */
export function createRawScanFingerprints(grams) {
  /** @type {string | undefined} */
  let lastContent;
  /** @type {ReturnType<typeof rowFingerprints> | undefined} */
  let last;
  return (/** @type {string} */ content) => {
    if (last && content === lastContent) return last;
    const fingerprints = rowFingerprints(content, grams);
    // The match and denial checks are consecutive. Keep at most one row's evidence.
    lastContent = content.length <= MAX_FINGERPRINT_UTF16 ? content : undefined;
    last = lastContent === undefined ? undefined : fingerprints;
    return fingerprints;
  };
}
