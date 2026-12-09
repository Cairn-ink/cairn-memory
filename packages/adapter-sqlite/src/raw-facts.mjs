import {
  boundedText, cleanContent, CoreError, factHidesRow, normalizeForHash, passageWithholding, prepareCoreText,
  PRIVACY_REDACTION_VERSIONS, redactCore, redactHostedCurrent, redactV1, validateSuppressionFact,
} from "@cairn-ink/core";
import { sha256 } from "./storage-values.mjs";

/** @import { FactMatchRow, StoredFact, TextDigest, TextFact } from "@cairn-ink/core" */
/** @import { CaptureMessage, Scope } from "@cairn-ink/core/ports" */
/** @import { Session } from "./raw-rows.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */

const { core, v1, hostedCurrent } = PRIVACY_REDACTION_VERSIONS;

/** @param {readonly StoredFact[]} facts */
export function forgetTextFacts(facts) {
  return facts.filter(({ fact }) => fact.kind === "text" && fact.origin === "forget");
}

/** @param {string} value @param {TextDigest["pipeline"]} pipeline @param {number} redactionVersion
 * @returns {TextDigest}
 */
function digest(value, pipeline, redactionVersion) {
  return { alg: "sha256", value: sha256(value), pipeline, redactionVersion, keyId: null };
}

/** @param {TextDigest[]} digests @param {TextDigest} next */
function appendDigest(digests, next) {
  if (!digests.some(existing => existing.value === next.value)) digests.push(next);
}

/** @param {TextFact} fact */
function hasUnkeyedDigestEvidence({ text }) {
  return text.keyId == null && text.shingles == null &&
    text.digests.every(({ alg, keyId, label }) => alg === "sha256" && keyId === null && label === undefined);
}

/** @param {string} content */
function plainSentenceDigest(content) {
  // One ASCII sentence, with no syntax for historical secret rules other than
  // Bearer and AKIA. All exact pipelines and sentence runs hash the same text.
  if (content.length > 4000 || !/^[A-Za-z0-9 ]+\.?$/u.test(content) || /bearer|akia/iu.test(content)) return;
  const normalized = normalizeForHash(content);
  if (normalized) return sha256(normalized);
}

/** Synchronous counterpart of Core's unkeyed allDigests.
 * @param {string} content
 */
function exactDigests(content) {
  const coreInput = normalizeForHash(prepareCoreText(content));
  const hostedInput = normalizeForHash(redactV1(cleanContent(content)));
  const digests = [digest(coreInput, "core", core)];
  if (hostedInput !== coreInput) appendDigest(digests, digest(hostedInput, "hosted-v1", v1));
  try {
    const engineInput = boundedText(content, 4000).toLowerCase();
    if (engineInput !== coreInput && engineInput !== hostedInput) {
      appendDigest(digests, digest(engineInput, "engine-legacy", v1));
    }
  } catch (error) {
    if (!(error instanceof CoreError) || error.code !== "invalid_text") throw error;
  }
  return digests;
}

/** @param {Scope} scope @param {Session} session
 * @param {Pick<CaptureMessage, "id" | "occurredAtMs"> & Partial<Pick<CaptureMessage, "content">>} message
 * @param {string} sessionKeyHash @param {boolean} withText
 * @returns {Extract<FactMatchRow, { type: "raw" }>}
 */
function evidence(scope, session, { id, content = "", occurredAtMs }, sessionKeyHash, withText) {
  return {
    type: "raw", scope, source: { client: session.client, sessionKeyHash, occurredAtMs },
    sessionKeyHash, messageKey: id, startUtf16: 0, endUtf16: content.length,
    digests: withText ? exactDigests(content) : undefined,
  };
}

// Necessary literal syntax for the frozen v1, hosted-current 2 and core 3
// redactors. No word boundary is assumed because a sentence slice can add one.
const HISTORICAL_ALIAS_CUE = /-----BEGIN|(?:sk|rk|pk)-|_|akia|eyj|bearer|api|access|auth|client|password/iu;

/**
 * Prepare a common, exact SHA preimage for each nonempty span bounded by offsets.
 * Return undefined if cleaning, redaction, or normalization can distinguish the
 * core, hosted and engine pipelines for those spans.
 * @param {string} text @param {readonly number[]} offsets Sorted, unique endpoints.
 */
function prepareUnkeyedDigestSpans(text, offsets) {
  if (v1 !== 1 || hostedCurrent !== 2 || core !== 3 ||
      cleanContent(text) !== text || HISTORICAL_ALIAS_CUE.test(text)) return;
  const normalized = text.normalize("NFKC");
  // Final sigma is the contextual default lowercase mapping. The aliases
  // lowercase on different sides of whitespace collapse.
  if (normalized.includes("Σ") || HISTORICAL_ALIAS_CUE.test(normalized)) return;
  const lowercase = normalized.toLowerCase();
  const noncanonicalSpace = /[^\S ]| {2}/u.test(lowercase);
  /** @type {Map<number, number>} */
  const positions = new Map();
  let start = 0;
  let normalizedStart = 0;
  let lowerStart = 0;
  for (const end of offsets) {
    const part = text.slice(start, end).normalize("NFKC");
    // A confirmed partition into substrings of the NFKC text also proves
    // that every concatenation of adjacent parts is already NFKC.
    if (!normalized.startsWith(part, normalizedStart)) return;
    normalizedStart += part.length;
    lowerStart += part.toLowerCase().length;
    positions.set(end, lowerStart);
    start = end;
  }
  if (normalizedStart !== normalized.length) return;

  return (/** @type {number} */ from, /** @type {number} */ to) => {
    const slice = lowercase.slice(positions.get(from), positions.get(to));
    return (noncanonicalSpace ? slice.replace(/\s+/gu, " ") : slice).trim();
  };
}

// Longest run of consecutive sentences matched against a forgotten text.
const MAX_SENTENCE_RUN = 8;

/** Sentence spans in order, using the document-card boundaries within each line.
 * @param {string} content @returns {{ lines: Array<[number, number]>, spans: Array<[number, number]> }} */
function sentenceSpans(content) {
  /** @type {Array<[number, number]>} */
  const spans = [];
  /** @type {Array<[number, number]>} */
  const lines = [];
  /** @param {number} start @param {number} end */
  const addLine = (start, end) => {
    if (start === end) return;
    lines.push([start, end]);
    let from = start;
    for (const match of content.slice(start, end).matchAll(/[。！？!?]|\.(?= )/gu)) {
      const cut = start + match.index + match[0].length;
      if (content.slice(from, cut).trim()) spans.push([from, cut]);
      from = cut;
    }
    if (content.slice(from, end).trim()) spans.push([from, end]);
  };
  let start = 0;
  for (const match of content.matchAll(/\r\n?|[\n\u2028\u2029]/gu)) {
    addLine(start, match.index);
    start = match.index + match[0].length;
  }
  addLine(start, content.length);
  return { lines, spans };
}

/** @param {Scope} scope @param {Session} session @param {readonly StoredFact[]} facts @param {SessionHasher} hashSession */
export function rawFactPolicy(scope, session, facts, hashSession) {
  const sessionKeyHash = hashSession(scope, session.client, session.sessionId);
  const withText = facts.some(({ fact }) => fact.kind === "text");
  /** @type {Set<string> | undefined} */
  let forgottenDigests;

  /** @param {StoredFact} stored @param {Extract<FactMatchRow, { type: "raw" }>} candidate */
  const match = (stored, candidate) => factHidesRow(stored, candidate, { rowShingles: false });

  return {
    sessionKeyHash,

    /** @param {CaptureMessage} message */
    evidence(message) {
      return evidence(scope, session, message, sessionKeyHash, withText);
    },

    /** @param {CaptureMessage} message @param {{definiteOnly?: boolean}} [options] */
    hides(message, { definiteOnly = false } = {}) {
      if (facts.length === 0) return false;
      if (!definiteOnly && facts.every(({ fact }) => fact.kind === "text" &&
          fact.owner === scope.owner && (fact.namespace ?? null) === scope.namespace && hasUnkeyedDigestEvidence(fact))) {
        const value = plainSentenceDigest(message.content);
        if (value !== undefined) return facts.some(({ fact }) =>
          fact.kind === "text" && fact.text.digests.some(digest => digest.value === value));
      }
      const candidate = evidence(scope, session, message, sessionKeyHash, withText);
      if (facts.some(stored => {
        const result = factHidesRow(stored, candidate, { rowShingles: false }, message.content, { definiteOnly });
        return definiteOnly ? result === true : result !== false;
      })) return true;
      if (!withText) return false;

      if (forgottenDigests === undefined) {
        forgottenDigests = new Set();
        for (const { fact } of facts) {
          if (fact.kind !== "text" || fact.owner !== scope.owner || (fact.namespace ?? null) !== scope.namespace) continue;
          for (const { alg, keyId, label, value } of fact.text.digests) {
            // Unlabelled SHA-256 aliases share a domain in the whole-turn matcher.
            if (alg === "sha256" && keyId === null && label === undefined) forgottenDigests.add(value);
          }
        }
      }
      const digests = forgottenDigests;
      if (!digests.size) return false;

      const { content } = message;
      const { lines, spans } = sentenceSpans(content);
      const endpoints = new Set([0, content.length]);
      for (const [start, end] of lines) endpoints.add(start).add(end);
      for (const [start, end] of spans) endpoints.add(start).add(end);
      const spell = prepareUnkeyedDigestSpans(content, [...endpoints].sort((a, b) => a - b));
      const seen = new Set([content]);
      /** @param {number} start @param {number} end */
      const matchesSpan = (start, end) => {
        const span = content.slice(start, end).trim();
        if (!span || seen.has(span)) return false;
        seen.add(span);
        if (spell) {
          const preimage = spell(start, end);
          return preimage !== "" && digests.has(sha256(preimage));
        }
        // A span that normalizes to nothing (for example only control characters) never matches.
        return !!normalizeForHash(cleanContent(span)) &&
          exactDigests(span).some(({ value }) => digests.has(value));
      };
      for (const [start, end] of lines) {
        if (matchesSpan(start, end)) return true;
      }
      // Runs may cross line breaks and keep the historic eight-sentence limit.
      // Their length is not capped.
      for (let first = 0; first < spans.length; first++) {
        for (let last = first; last < spans.length && last - first < MAX_SENTENCE_RUN; last++) {
          if (matchesSpan(spans[first][0], spans[last][1])) return true;
        }
      }
      return false;
    },

    /** @param {CaptureMessage} message */
    purges(message) {
      const candidate = evidence(scope, session, message, sessionKeyHash, withText);
      return facts.some(stored => match(stored, candidate) === true);
    },

    /** @param {Pick<CaptureMessage, "id" | "occurredAtMs">} message @param {boolean} failClosed */
    refusesSource(message, failClosed) {
      const candidate = evidence(scope, session, message, sessionKeyHash, false);
      return facts.some(stored => {
        const { fact } = stored;
        if (fact.kind === "rawSpan") {
          // A shorter replay of the same message must not evade a span fact.
          return match(stored, { ...candidate, startUtf16: fact.startUtf16, endUtf16: fact.endUtf16 }) !== false;
        }
        if (fact.kind !== "window") return false;
        const result = match(stored, candidate);
        return result === true || (failClosed && result !== false);
      });
    },
  };
}

/** @param {StoredFact[]} facts @param {string} content @param {ReadonlySet<string>} [legacy]
 * @param {string} [retirementHash] @param {boolean} [failClosed]
 */
export function importTextBlocked(facts, content, legacy, retirementHash, failClosed = true) {
  const texts = facts.map(({ fact }) => fact).filter(fact => fact.kind === "text");
  if (!texts.length && !legacy?.size) return false;
  if (texts.every(hasUnkeyedDigestEvidence)) {
    const value = plainSentenceDigest(content);
    if (value !== undefined) return (value !== retirementHash && legacy?.has(value) === true) ||
      texts.some(({ text }) => text.digests.some(digest => digest.value === value));
  }
  const original = cleanContent(content);
  const normalized = original.normalize("NFKC");
  const prepared = redactCore(normalized);
  if (!prepared) return exactDigests(original).some(({ value }) => value !== retirementHash && legacy?.has(value)) ||
    (failClosed && texts.some(unavailableLegacyDomain));

  // Match the exact aliases Core uses at capture admission, including historical redaction spellings.
  /** @type {Map<string, TextDigest[]>} */
  const spellings = new Map();
  /** @type {Array<[string, TextDigest["pipeline"], number]>} */
  const variants = [[original, "hosted-v1", v1], [redactV1(original), "hosted-v1", v1],
    [redactHostedCurrent(original), "hosted-v1", hostedCurrent], [prepared, "core", core],
    [redactV1(normalized), "hosted-v1", v1]];
  for (const [variant, pipeline, version] of variants) {
    const spelling = normalizeForHash(variant);
    const digests = exactDigests(variant);
    appendDigest(digests, digest(spelling, pipeline, version));
    if (digests.some(({ value }) => value !== retirementHash && legacy?.has(value))) return true;
    spellings.set(spelling, digests);
  }
  const verdict = passageWithholding(Array.from(spellings.values(), digests => ({ digests, shingles: null, keyId: null })), texts);
  return verdict === true || (failClosed && verdict === "ineligible");
}

/** @param {TextFact} fact */
function unavailableLegacyDomain({ text }) {
  return text.digests.every(({ keyId }) => keyId !== null) &&
    text.digests.some(({ label, pipeline }) => (label ?? pipeline) !== "core");
}

/** @param {Scope} scope @param {readonly StoredFact[]} supplied @returns {StoredFact[]} */
export function purgeFacts(scope, supplied) {
  if (!Array.isArray(supplied)) throw new CoreError("invalid_input");
  return Array.from(supplied, stored => {
    if (!stored || typeof stored.factId !== "string" || !stored.factId || typeof stored.incarnation !== "string" ||
        typeof stored.epoch !== "bigint" || !Number.isSafeInteger(stored.createdAtMs)) throw new CoreError("invalid_input");
    return { ...stored, fact: validateSuppressionFact(stored.fact) };
  }).filter(({ fact }) => fact.owner === scope.owner && (fact.namespace ?? null) === scope.namespace &&
    (fact.kind === "text" || fact.kind === "rawSpan"));
}
