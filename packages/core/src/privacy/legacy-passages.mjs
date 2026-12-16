import { signBoundary } from "./fingerprint.mjs";
import { hasMaskEvidence, matchingAnchorSkips } from "./mask-evidence.mjs";
import { lookupMaskSpellings } from "./mask-spelling-memo.mjs";
import { redactCore, redactHostedCurrent, redactV1 } from "./redact.mjs";
import { StreamingSha256 } from "./streaming-sha256.mjs";
import { cleanContent, KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts, normalizeForHash } from "./text.mjs";

/** @import { Scope } from "../ports/common.d.ts" */
/** @import { TextDigest, TextFact } from "../suppression-fact.mjs" */
/** @import { MaskedPassageOptions } from "./legacy-passages.mjs" */
/** @import { MaskedReadFact } from "./mask-evidence.mjs" */

export const MAX_LEGACY_PASSAGE_SENTENCES = 2_000;
const MAX_LEGACY_PASSAGE_TEXT_UNITS = 200_000;
const encoder = new TextEncoder();
const sentenceBreaks = /([.!?。！？．]+)(["'”’」』）)\]]*)|\r\n?|[\n\u2028\u2029]/gu;

/** @param {TextDigest} digest */
function isHostedSha(digest) {
  return digest.alg === "sha256" && digest.keyId === null && digest.pipeline === "hosted-v1";
}

/** @param {TextFact} fact */
export function hasLegacyPassageDigest(fact) {
  return fact.kind === "text" && fact.mode === "full" && !fact.text.shingles?.length &&
    fact.text.digests.some(isHostedSha);
}

/**
 * Retain line breaks as boundaries before normalizeForHash collapses their
 * whitespace. Keep a single space between sentences only where one existed.
 * @param {string} spelling
 * @param {boolean} [contextual]
 * @returns {Array<{ text: string, spaceBefore: boolean, start: number, end: number }> | null}
 */
export function sentencesOf(spelling, contextual = false) {
  // Keep fullwidth periods distinguishable until the sentence slices are hashed.
  const text = spelling.split("．").map(part => part.normalize("NFKC")).join("．");
  const lowercase = contextual ? text.replaceAll("．", ".").toLowerCase() : undefined;
  /** @type {NonNullable<ReturnType<typeof sentencesOf>>} */
  const sentences = [];
  let start = 0;
  let previousEnd = 0;
  let lowercaseStart = 0;
  /** @param {number} end @param {number} nextStart */
  function add(end, nextStart) {
    const slice = text.slice(start, end);
    let normalized;
    if (lowercase === undefined) {
      normalized = normalizeForHash(slice);
    } else {
      // Casing can expand a slice (e.g. İ). Sigma context changes its spelling,
      // but the length is the same whether the slice is lowercased alone or in context.
      const lowercaseEnd = lowercaseStart + slice.toLowerCase().length;
      normalized = lowercase.slice(lowercaseStart, lowercaseEnd).replace(/\s+/gu, " ").trim();
      lowercaseStart = lowercaseEnd + (nextStart - end);
    }
    if (normalized) {
      sentences.push({ text: normalized, spaceBefore: start > previousEnd || /^\s/u.test(slice), start, end });
      previousEnd = end - (slice.length - slice.trimEnd().length);
    }
    start = nextStart;
  }
  for (const match of text.matchAll(sentenceBreaks)) {
    const punctuation = match[0];
    const end = match.index + punctuation.length;
    const lineBreak = /^\s/u.test(punctuation);
    if (punctuation === "." && /[A-Za-z0-9]/u.test(text.charAt(end))) continue;
    if (match[2]) {
      const terminatorEnd = match.index + match[1].length;
      add(terminatorEnd, terminatorEnd);
      if (sentences.length > MAX_LEGACY_PASSAGE_SENTENCES) return null;
    }
    add(lineBreak ? match.index : end, end);
    if (sentences.length > MAX_LEGACY_PASSAGE_SENTENCES) return null;
  }
  add(text.length, text.length);
  return sentences.length > MAX_LEGACY_PASSAGE_SENTENCES ? null : sentences;
}

/** @param {string} raw */
function historicalSpellings(raw) {
  const clean = cleanContent(raw);
  const normalized = clean.normalize("NFKC");
  const hostedV1 = redactV1(clean);
  const spellings = new Set();
  for (const [text, redact, redacted] of /** @type {const} */ ([
    [clean, redactV1, hostedV1],
    [normalized, redactV1, redactV1(normalized)],
    [clean, redactHostedCurrent, redactHostedCurrent(clean)],
  ])) {
    spellings.add(redacted);
    if (redacted === text) continue;
    // A redaction can swallow trailing punctuation. A newline in the existing
    // whitespace keeps the boundary without introducing a space in the digest.
    const marked = text.replace(/([.!?。！？．])[^\S\r\n]/gu, "$1\n");
    if (marked !== text) spellings.add(redact(marked));
  }
  const contextualSpelling = normalized.includes("Σ") ? hostedV1 : undefined;
  return { spellings, contextualSpelling };
}

/**
 * Compare every contiguous run with the legacy SHA set. Substrings within a
 * sentence, bullet prefixes and paraphrases are outside this SHA-only check.
 * @param {Scope} scope @param {readonly TextFact[]} facts
 * @param {{failClosed?: boolean}} [options]
 * @returns {((raw: string) => boolean) | undefined}
 */
export function legacyPassageMatcher(scope, facts, { failClosed = true } = {}) {
  if (facts.length === 0) return undefined;
  const digests = new Set();
  for (const fact of facts) {
    if (fact.owner !== scope.owner || (fact.namespace ?? null) !== scope.namespace || !hasLegacyPassageDigest(fact)) continue;
    for (const digest of fact.text.digests) {
      if (!isHostedSha(digest)) continue;
      digests.add(digest.value);
    }
  }
  return passageMatcher(digests, historicalSpellings, failClosed);
}

/** In a uniform suffix, every later run already occurred from its first start.
 * @param {NonNullable<ReturnType<typeof sentencesOf>>} sentences */
function lastDistinctStart(sentences) {
  let last = sentences.length - 1;
  while (last > 0 && sentences[last].text === sentences[last - 1].text &&
    (last === sentences.length - 1 || sentences[last].spaceBefore === sentences[last + 1].spaceBefore)) {
    last--;
  }
  return last;
}

/** Compile the exact MAC domains once. A boundary match uses the same normalized
 * contiguous runs as the SHA scanner, including runs across line breaks.
 * @param {Scope} scope @param {readonly TextFact[]} facts @param {string} hostedPrefix */
export function keyedForgetPassages(scope, facts, hostedPrefix) {
  /** @type {Map<string, Map<string, Set<string>>>} */
  const domains = new Map();
  for (const fact of facts) {
    if (fact.origin !== "forget" || fact.mode !== "exact" || fact.owner !== scope.owner ||
        (fact.namespace ?? null) !== scope.namespace) continue;
    for (const { alg, keyId, pipeline, label, value } of fact.text.digests) {
      if (alg !== "hmac" || !keyId || (label !== undefined && label !== pipeline) ||
          (pipeline !== "core" && pipeline !== "hosted-v1")) continue;
      const byPrefix = domains.get(keyId) ?? new Map();
      const prefix = pipeline === "core" ? "" : hostedPrefix;
      const targets = byPrefix.get(prefix) ?? new Set();
      targets.add(value);
      byPrefix.set(prefix, targets);
      domains.set(keyId, byPrefix);
    }
  }
  if (!domains.size) return;
  /** @param {string} raw @param {readonly import("./fingerprint.mjs").FingerprintKey[]} keys
   * @param {boolean} [failClosed] */
  return async (raw, keys, failClosed = true) => {
    if (raw.length > MAX_LEGACY_PASSAGE_TEXT_UNITS) return failClosed;
    const clean = cleanContent(raw);
    const normalized = clean.normalize("NFKC");
    const core = redactCore(normalized);
    const hosted = new Set([redactV1(clean), redactV1(normalized)]);
    /** @type {Map<string, ReturnType<typeof sentencesOf>>} */
    const slices = new Map();
    for (const key of keys) {
      const byPrefix = domains.get(key.id);
      if (!byPrefix) continue;
      for (const [prefix, targets] of byPrefix) {
        for (const spelling of prefix ? hosted : [core]) {
          if (!slices.has(spelling)) slices.set(spelling, sentencesOf(spelling));
          const parts = slices.get(spelling);
          if (!parts) {
            if (failClosed) return true;
            continue;
          }
          /** @type {Promise<boolean>[]} */
          const pending = [];
          const seen = new Set();
          let units = 0;
          const lastStart = lastDistinctStart(parts);
          for (let i = 0; i <= lastStart; i++) {
            let text = "";
            for (let j = i; j < parts.length; j++) {
              text += (j > i && parts[j].spaceBefore ? " " : "") + parts[j].text;
              if (seen.has(text)) continue;
              if (units < 200_000) {
                seen.add(text);
                units += text.length;
              }
              pending.push(signBoundary(key.signingKey, prefix + text, targets));
              if (pending.length === 64 && (await Promise.all(pending.splice(0))).some(hit => hit)) return true;
            }
          }
          if ((await Promise.all(pending)).some(hit => hit)) return true;
        }
      }
    }
    return false;
  };
}

/** @param {Scope} scope @param {readonly TextFact[]} facts @param {{failClosed?: boolean}} [options] */
export function forgetPassageMatcher(scope, facts, { failClosed } = {}) {
  return scopedPassageMatcher(scope, facts, { failClosed });
}

/** @param {Scope} scope @param {readonly TextFact[]} facts
 * @param {{failClosed?: boolean, allOrigins?: boolean}} [options] */
function scopedPassageMatcher(scope, facts, { failClosed = true, allOrigins = false } = {}) {
  const core = new Set();
  const hosted = new Set();
  for (const fact of facts) {
    if ((!allOrigins && fact.origin !== "forget") || fact.owner !== scope.owner || (fact.namespace ?? null) !== scope.namespace) continue;
    for (const digest of fact.text.digests) {
      if (isHostedSha(digest)) hosted.add(digest.value);
      if (digest.alg === "sha256" && digest.keyId === null && digest.pipeline === "core") core.add(digest.value);
    }
  }
  const coreMatch = passageMatcher(core, raw => ({
    spellings: [redactCore(cleanContent(raw).normalize("NFKC"))], contextualSpelling: undefined,
  }), failClosed);
  const hostedMatch = passageMatcher(hosted, historicalSpellings, failClosed);
  if (!coreMatch) return hostedMatch;
  if (!hostedMatch) return coreMatch;
  return raw => coreMatch(raw) || hostedMatch(raw);
}

/** @type {typeof import("./legacy-passages.mjs").prepareMaskedShaRead} */
export function prepareMaskedShaRead(scope, facts, { fingerprintKey, plan, allOrigins = false } = {}) {
  try {
    const marked = facts.flatMap((fact, index) =>
      fact.kind === "text" && (allOrigins || fact.origin === "forget") && hasMaskEvidence(fact) ? [{ fact, index }] : []);
    const options = { failClosed: false, allOrigins };
    const match = scopedPassageMatcher(scope, marked.map(({ fact }) => fact), options);
    if (!match) return () => "clear";
    const planned = matchingAnchorSkips(plan, scope, facts, fingerprintKey);
    const workLimit = fingerprintKey ? undefined : KEYLESS_MASK_WORK_UNITS;
    /** @param {string} raw */
    function computeVariants(raw) {
      const variants = maskedComparisonTexts(raw, undefined, workLimit);
      return variants;
    }
    // The compiled matchers and the plan refer to the same read snapshot.
    const filtered = planned && scopedPassageMatcher(scope,
      marked.filter(({ index }) => !planned.skips(index)).map(({ fact }) => fact), options);
    return (texts, memo) => {
      try {
        const inputs = typeof texts === "string" ? [texts] : planned ? texts.slice() : texts;
        const compare = planned?.covers(inputs) ? filtered : match;
        if (compare) for (const raw of inputs) {
          const cached = lookupMaskSpellings(raw, workLimit, memo);
          const variants = cached === undefined ? computeVariants(raw) : cached;
          if (!variants) return "unavailable";
          if (variants.some(compare)) return "masked";
        }
        return "clear";
      } catch {
        return "unavailable";
      }
    };
  } catch {
    return () => "unavailable";
  }
}

/** @type {typeof import("./legacy-passages.mjs").readTimeMaskedPassageWithholding} */
export function readTimeMaskedPassageWithholding(scope, facts, options) {
  const detailed = prepareMaskedShaRead(scope, facts, options);
  return Object.assign((/** @type {string | readonly string[]} */ texts) => detailed(texts) !== "clear", { detailed });
}

/** @param {Scope} scope @param {readonly MaskedReadFact[]} facts
 * @param {Omit<MaskedPassageOptions, "allOrigins"> & {failClosed?: boolean}} [options]
 */
export const readTimePassageWithholding = (scope, facts, { failClosed, fingerprintKey, plan } = {}) => {
  const original = forgetPassageMatcher(scope, facts, { failClosed });
  if (!original) return original;
  const masked = readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey, plan });
  return (/** @type {string} */ raw) => original(raw) || masked(raw);
};

/** @param {ReadonlySet<string>} digests
 * @param {(raw: string) => {spellings: Iterable<string>, contextualSpelling?: string}} spellingsFor
 * @param {boolean} [failClosed]
 * @returns {((raw: string) => boolean) | undefined}
 */
function passageMatcher(digests, spellingsFor, failClosed = true) {
  if (digests.size === 0) return undefined;
  const prefixes = new Set([...digests].map(value => Number.parseInt(value.slice(0, 8), 16)));

  return raw => {
    if (raw.length > MAX_LEGACY_PASSAGE_TEXT_UNITS) return failClosed;
    const stream = new StreamingSha256();
    const copy = new StreamingSha256();
    /** @param {ReturnType<typeof sentencesOf>} sentences */
    function matches(sentences) {
      if (sentences === null) return failClosed;
      const starts = sentences.map(({ text }) => encoder.encode(text));
      const tails = sentences.map(({ text, spaceBefore }, i) => spaceBefore ? encoder.encode(" " + text) : starts[i]);
      const lastStart = lastDistinctStart(sentences);
      for (let i = 0; i <= lastStart; i++) {
        stream.reset();
        stream.update(starts[i]);
        for (let j = i; j < starts.length; j++) {
          if (j > i) stream.update(tails[j]);
          copy.copyFrom(stream);
          const state = copy.finish();
          if (prefixes.has(state[0]) &&
              digests.has(Array.from(state, word => word.toString(16).padStart(8, "0")).join(""))) return true;
        }
      }
      return false;
    }
    const { spellings, contextualSpelling } = spellingsFor(raw);
    for (const spelling of spellings) {
      if (matches(sentencesOf(spelling))) return true;
    }
    return contextualSpelling !== undefined && matches(sentencesOf(contextualSpelling, true));
  };
}
