import { CoreError } from "../errors.mjs";
import { coreDigest, coreFingerprintLabels, digestAliasInputs, signBoundary, shingleGrams, signShingleGrams, textVariants } from "./fingerprint.mjs";
import { hasMaskEvidence, interiorMaskGrams, matchingAnchorSkips } from "./mask-evidence.mjs";
import { lookupMaskSpellings } from "./mask-spelling-memo.mjs";
import { redactCore, redactHostedCurrent, redactV1 } from "./redact.mjs";
import { StreamingSha256 } from "./streaming-sha256.mjs";
import { cleanContent, KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts, normalizeForHash, prepareCoreText } from "./text.mjs";

/** @import { RetainedDigester } from "../ports/privacy.d.ts" */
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

// Shared across spellings, signers and candidate confirmations for one message.
export const MAX_BOUNDARY_SIGNATURES = 2_048;
const SPLITTER_VERSION = 1;

/** @typedef {NonNullable<ReturnType<typeof sentencesOf>>} Parts */
/** @typedef {import("./fingerprint.mjs").FingerprintKey} Signer */
/** @typedef {NonNullable<TextFact["text"]["sentenceMacs"]>} SentenceMacs */

/** @param {SentenceMacs} evidence */
function binding({ version, keyId, whole, values }) {
  return JSON.stringify(["cairn.boundary", version, keyId, whole, values]);
}

/** Exact writers know the preimage here. A store receiving only a MAC cannot derive it.
 * Split the canonical preimage so whitespace changes cannot change the sequence.
 * @param {string} raw @param {Signer} key @returns {Promise<TextFact["text"]>} */
export async function keyedExactText(raw, key) {
  const digest = await coreDigest(raw, key);
  const digests = [digest];
  const parts = sentencesOf(normalizeForHash(prepareCoreText(raw)));
  if (!parts?.length) return { digests };
  const values = await signShingleGrams(parts.map(part => part.text), key, coreFingerprintLabels);
  const sentenceMacs = { version: SPLITTER_VERSION, keyId: key.id, whole: digest.value, values, proof: "" };
  [sentenceMacs.proof] = await signShingleGrams([binding(sentenceMacs)], key, coreFingerprintLabels);
  return { digests, sentenceMacs };
}

/** @param {Signer} key @param {TextFact[]} facts @param {VerifiedSignatures} [verified] */
function prepareBoundaryFacts(key, facts, verified) {
  const grams = new Set();
  let short = false;
  let exhaustive = false;
  for (const { mode, text } of facts) {
    if (mode === "full" && text.shingles && text.keyId === key.id) {
      if (!text.shingles.length) short = true;
      for (const gram of text.shingles) grams.add(gram);
      continue;
    }
    // A quote after a terminator can split differently at the start of
    // a run. Exact facts always need the bounded whole-digest scan.
    exhaustive = true;
    break;
  }
  // Compile the verified spellings once per signing domain. Coverage must
  // include every stored shingle, even when the scan supplied other facts.
  if (!exhaustive && grams.size && verified?.signer === key.signingKey) {
    const possible = new Set();
    const missing = new Set(grams);
    for (const [gram, mac] of verified.macs) {
      if (grams.has(mac)) possible.add(gram);
      missing.delete(mac);
    }
    if (!missing.size) return { grams, short, exhaustive, possible };
  }
  return { grams, short, exhaustive, possible: undefined };
}

/** @typedef {ReturnType<typeof prepareBoundaryFacts>} BoundaryFacts */
/** @typedef {{signer: CryptoKey, macs: ReadonlyMap<string, string>}} VerifiedSignatures */
/** @typedef {{ targets: Set<string>, facts: TextFact[], prepared: WeakMap<CryptoKey, BoundaryFacts> }} Domain */

/** @param {Parts} parts */
function joinSentences(parts) {
  const offsets = [];
  let joined = "";
  for (const { text, spaceBefore } of parts) {
    if (joined && spaceBefore) joined += " ";
    offsets.push(joined.length);
    joined += text;
  }
  return { joined, offsets };
}

/** @param {Parts} parts @param {Signer | undefined} key @param {BoundaryFacts} evidence */
async function candidateRuns(parts, key, { grams, short, exhaustive, possible: known }) {
  const { joined, offsets } = joinSentences(parts);
  // A Core fact can also carry prefixed MAC aliases or shingles of the
  // unredacted spelling. They are not proof about a transformed preimage.
  if (grams.size && (joined.includes("[redacted]") || joined.includes(coreFingerprintLabels.legacyExactPrefix))) {
    exhaustive = true;
  }
  // Every complete sentence of at least four code points contributes its
  // first and last grams to the writer's set. A miss cuts off all longer runs
  // from that start. Short fragments need the gram crossing their boundary.
  const starts = !exhaustive && grams.size ? offsets.map(offset => Array.from(joined.slice(offset, offset + 8)).slice(0, 4).join("")) : [];
  const tails = starts.length ? parts.map(({ text }) => {
    const last = Array.from(text.slice(-8)).slice(-4);
    return last.length === 4 ? last.join("") : "";
  }) : [];
  const possible = known ?? new Set();
  if (!known && key && starts.length) {
    const distinct = [...new Set([...starts, ...tails.filter(gram => gram.length > 0)])];
    const signed = await signShingleGrams(distinct, key, coreFingerprintLabels);
    distinct.forEach((gram, index) => { if (grams.has(signed[index])) possible.add(gram); });
  }
  const lastStart = lastDistinctStart(parts);
  return (function* () {
    // Try shorter runs first. For legacy facts this prioritizes single
    // sentences anywhere in the turn and keeps the signing inputs small.
    if (exhaustive) {
      for (let width = 1; width <= parts.length; width++) {
        for (let i = 0; i <= lastStart && i + width <= parts.length; i++) {
          const end = i + width - 1;
          yield joined.slice(offsets[i], offsets[end] + parts[end].text.length);
        }
      }
      return;
    }
    for (let i = 0; i <= lastStart; i++) {
      let full = possible.has(starts[i]);
      for (let j = i; j < parts.length; j++) {
        const end = offsets[j] + parts[j].text.length;
        if (full && tails[j] && (!possible.has(starts[j]) || !possible.has(tails[j]))) full = false;
        // At most three Unicode code points can occupy up to six UTF-16 units.
        const tiny = end - offsets[i] <= 6 && Array.from(joined.slice(offsets[i], end)).length < 4;
        if (!full && !tiny) break;
        if (tiny ? short : full) yield joined.slice(offsets[i], end);
      }
    }
  })();
}

/** @param {RetainedDigester} signer @param {string} text @param {ReadonlySet<string>} targets */
async function retainedBoundary(signer, text, targets) {
  try {
    const mac = await signer.mac(text);
    if (typeof mac === "string" && /^[0-9a-f]{64}$/u.test(mac)) return targets.has(mac);
  } catch {
    // An unavailable domain cannot establish a miss.
  }
  return /** @type {const} */ ("unavailable");
}

/** Compile the forget MAC domains once. A boundary match uses the same normalized
 * contiguous runs as the SHA scanner, including runs across line breaks.
 * @param {Scope} scope @param {readonly TextFact[]} facts @param {string} hostedPrefix
 * @param {readonly RetainedDigester[]} [retained] Capture supplies retained Core signers for exact facts.
 * @param {() => never} [onLimit] */
export function keyedForgetPassages(scope, facts, hostedPrefix, retained, onLimit) {
  /** @type {Map<string, Map<string, Domain>>} */
  const domains = new Map();
  for (const fact of facts) {
    if (fact.origin !== "forget" || fact.owner !== scope.owner ||
        (fact.namespace ?? null) !== scope.namespace) continue;
    if (retained && fact.mode !== "exact") continue;
    for (const { alg, keyId, pipeline, label, value } of fact.text.digests) {
      if (retained && pipeline !== "core") continue;
      if (alg !== "hmac" || !keyId || (label !== undefined && label !== pipeline) ||
          (pipeline !== "core" && pipeline !== "hosted-v1")) continue;
      const byPrefix = domains.get(keyId) ?? new Map();
      const prefix = pipeline === "core" ? "" : hostedPrefix;
      const group = byPrefix.get(prefix) ?? { targets: new Set(), facts: [], prepared: new WeakMap() };
      group.targets.add(value);
      group.facts.push(fact);
      byPrefix.set(prefix, group);
      domains.set(keyId, byPrefix);
    }
  }
  if (!domains.size) return;
  /** @param {string} raw @param {readonly Signer[]} keys @param {boolean} [failClosed]
   * @param {VerifiedSignatures} [verified] */
  return async (raw, keys, failClosed = true, verified) => {
    if (raw.length > MAX_LEGACY_PASSAGE_TEXT_UNITS) return retained ? "unavailable" : onLimit?.() ?? failClosed;
    const clean = cleanContent(raw);
    const normalized = clean.normalize("NFKC");
    const core = redactCore(normalized);
    const hosted = new Set([redactV1(clean), redactV1(normalized)]);
    let remaining = MAX_BOUNDARY_SIGNATURES;
    // Raw readers supply their own ring. Capture must cover every exact Core
    // domain, including those for which only an adapter signer is available.
    const selections = retained ? Array.from(domains, ([id, byPrefix]) => {
      const key = keys.find(key => key.id === id);
      if (key) return { byPrefix, key, digester: undefined };
      const digester = retained.find(d => d.keyId === id && d.label === "core" && d.alg === "hmac");
      return { byPrefix, key: undefined, digester };
    }) : keys.flatMap(key => {
      const byPrefix = domains.get(key.id);
      return byPrefix ? [{ byPrefix, key, digester: undefined }] : [];
    });
    for (const { byPrefix, key, digester } of selections) {
      if (!key && !digester) return "unavailable";
      /** @param {string} text @param {ReadonlySet<string>} targets */
      const check = (text, targets) => digester ? retainedBoundary(digester, text, targets)
        : signBoundary(key.signingKey, text, targets);
      for (const [prefix, { targets, facts, prepared }] of byPrefix) {
        for (const spelling of prefix ? hosted : [core]) {
          const parts = sentencesOf(spelling);
          if (!parts) {
            if (retained) return "unavailable";
            onLimit?.();
            if (failClosed) return true;
            continue;
          }
          /** @type {Promise<boolean | "unavailable">[]} */
          const pending = [];
          const flush = async () => (await Promise.all(pending.splice(0))).find(result => result !== false);
          const seen = new Set();
          let units = 0;
          // Share only fact evidence within this matcher and signing domain.
          let evidence = key && prepared.get(key.signingKey);
          if (key && !evidence) {
            evidence = prepareBoundaryFacts(key, facts, verified);
            prepared.set(key.signingKey, evidence);
          }
          // Retained signers have no shingle prefilter. Use the same bounded exhaustive scan.
          evidence ??= { grams: new Set(), short: false, exhaustive: true, possible: undefined };
          for (const text of await candidateRuns(parts, key, evidence)) {
            if (seen.has(text)) continue;
            if (units < 200_000) {
              seen.add(text);
              units += text.length;
            }
            if (remaining === 0) {
              return (await flush()) ?? "unavailable";
            }
            remaining--;
            pending.push(check(prefix + text, targets));
            if (pending.length === 64) {
              const result = await flush();
              if (result) return result;
            }
          }
          const result = await flush();
          if (result) return result;
        }
      }
    }
    return false;
  };
}

/** @param {Scope} scope @param {readonly TextFact[]} facts
 * @param {{failClosed?: boolean, onLimit?: () => never, forgetText?: string}} [options] */
export function forgetPassageMatcher(scope, facts, { failClosed, onLimit, forgetText } = {}) {
  return scopedPassageMatcher(scope, facts, { failClosed, onLimit, forgetText });
}

/** @param {Scope} scope @param {readonly TextFact[]} facts
 * @param {{failClosed?: boolean, onLimit?: () => never, allOrigins?: boolean, forgetText?: string}} [options] */
function scopedPassageMatcher(scope, facts, { failClosed = true, onLimit, allOrigins = false, forgetText } = {}) {
  const core = new Set();
  const hosted = new Set();
  for (const fact of facts) {
    if ((!allOrigins && fact.origin !== "forget") || fact.owner !== scope.owner || (fact.namespace ?? null) !== scope.namespace) continue;
    for (const digest of fact.text.digests) {
      if (isHostedSha(digest)) hosted.add(digest.value);
      if (digest.alg === "sha256" && digest.keyId === null && digest.pipeline === "core") core.add(digest.value);
    }
  }
  // Only the current write has the original text. Check the actual stored
  // digests before using it, as an older spelling can survive in textHash.
  const verified = new Map();
  if ((core.size || hosted.size) && typeof forgetText === "string") {
    const aliasHash = new StreamingSha256();
    for (const text of new Set(digestAliasInputs(forgetText)
      .filter(alias => alias.pipeline !== "engine-legacy").map(alias => alias.text))) {
      if (!text) continue;
      aliasHash.reset();
      aliasHash.update(encoder.encode(text));
      verified.set(Array.from(aliasHash.finish(), word => word.toString(16).padStart(8, "0")).join(""), text);
    }
  }
  const coreMatch = passageMatcher(core, raw => ({
    spellings: [redactCore(cleanContent(raw).normalize("NFKC"))], contextualSpelling: undefined,
  }), failClosed, onLimit, verified);
  const hostedMatch = passageMatcher(hosted, historicalSpellings, failClosed, onLimit, verified);
  if (!coreMatch) return hostedMatch;
  if (!hostedMatch) return coreMatch;
  return raw => coreMatch(raw) || hostedMatch(raw);
}

/** The masked readers accept the digester interface. Give them lookup-only
 * evidence, with no fallback to the adapter while a transaction is open.
 * @type {import("../service/capture.mjs").RetainedMaskEvidence}
 */
export function retainedMaskEvidence(digesters) {
  /** @type {{ signer: RetainedDigester, values: Map<string, string | undefined> }[]} */
  const domains = digesters?.map(signer => ({ signer, values: new Map() })) ?? [];
  /** @type {RetainedDigester[]} */
  const lookups = domains.map(({ signer: { alg, keyId, label }, values }) => ({
    alg, keyId, label,
    async mac(text) {
      const value = values.get(text);
      if (value === undefined) throw new CoreError("fingerprint_unavailable");
      return value;
    },
  }));
  /** @param {string[]} texts */
  async function prepare(texts) {
    if (!domains.length) return;
    const inputs = new Set();
    const grams = new Set(interiorMaskGrams);
    for (const raw of texts) {
      for (const masked of maskedComparisonTexts(raw)) {
        for (const [variant] of textVariants(masked, prepareCoreText(masked))) {
          const normalized = normalizeForHash(variant);
          inputs.add(normalized);
          for (const gram of shingleGrams(normalized)) grams.add(gram);
        }
      }
    }
    for (const { signer, values } of domains) {
      const needed = signer.alg === "hmac" && signer.label === "core" ? new Set([...inputs, ...grams]) : inputs;
      const missing = [...needed].filter(text => !values.has(text));
      for (let i = 0; i < missing.length; i += 64) {
        await Promise.all(missing.slice(i, i + 64).map(async text => {
          try {
            values.set(text, await signer.mac(text));
          } catch {
            values.set(text, undefined);
          }
        }));
      }
    }
  }
  return { lookups, prepare };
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

/** Match only whole runs, with the same inter-sentence whitespace as the
 * streaming matcher. A verified spelling needs no enumeration of run lengths.
 * @param {Parts} parts @param {string[]} targets */
function matchesKnownPassage(parts, targets) {
  const { joined, offsets } = joinSentences(parts);
  const ends = new Set(parts.map(({ text }, i) => offsets[i] + text.length));
  return offsets.some(start => targets.some(target =>
    ends.has(start + target.length) && joined.startsWith(target, start)));
}

/** @param {ReadonlySet<string>} digests
 * @param {(raw: string) => {spellings: Iterable<string>, contextualSpelling?: string}} spellingsFor
 * @param {boolean} [failClosed] @param {() => never} [onLimit]
 * @param {ReadonlyMap<string, string>} [verified]
 * @returns {((raw: string) => boolean) | undefined}
 */
function passageMatcher(digests, spellingsFor, failClosed = true, onLimit, verified) {
  if (digests.size === 0) return undefined;
  const targets = verified && [...digests].map(digest => verified.get(digest)).filter(text => text !== undefined);
  const prefixes = new Set([...digests].map(value => Number.parseInt(value.slice(0, 8), 16)));

  function hashRuns() {
    const stream = new StreamingSha256();
    const copy = new StreamingSha256();
    return (/** @type {Parts} */ sentences) => {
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
    };
  }
  const known = targets?.length === digests.size
    ? (/** @type {Parts} */ parts) => matchesKnownPassage(parts, targets) : undefined;
  return raw => {
    if (raw.length > MAX_LEGACY_PASSAGE_TEXT_UNITS) return onLimit?.() ?? failClosed;
    const compare = known ?? hashRuns();
    /** @param {ReturnType<typeof sentencesOf>} sentences */
    function matches(sentences) {
      return sentences === null ? onLimit?.() ?? failClosed : compare(sentences);
    }
    const { spellings, contextualSpelling } = spellingsFor(raw);
    for (const spelling of spellings) {
      if (matches(sentencesOf(spelling))) return true;
    }
    return contextualSpelling !== undefined && matches(sentencesOf(contextualSpelling, true));
  };
}
