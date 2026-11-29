import {
  allDigests, CoreError, coreDigest, coreFingerprintLabels, factHidesRow, isCoreError, legacyExactMac, passageShingles,
  PRIVACY_REDACTION_VERSIONS, redactV1,
} from "../../core/src/index.mjs";
import { textVariants } from "../../core/src/privacy/fingerprint.mjs";
import { normalizeForHash, prepareCoreText } from "../../core/src/privacy/text.mjs";
import { forgetPassageMatcher, MAX_LEGACY_PASSAGE_SENTENCES } from "../../core/src/privacy/legacy-passages.mjs";
import { createCaptureProofs, readLineageFence } from "./capture-source.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";
import { inputText, invalid } from "./memory-input.mjs";
import { readVisibilityFacts } from "./memory-visibility.mjs";

/** @import { FactMatchRow, FingerprintKey, StoredFact } from "../../core/src/index.mjs" */
/** @import { RawSegment, Scope } from "../../core/src/ports/index.d.ts" */
/** @import { CaptureOptions } from "./capture.d.mts" */
/** @import { Query } from "./memory-rows.mjs" */
/** @typedef {Pick<CaptureOptions, "lineageSecret" | "hashSessionKey"> & {
 *   onLineageOverflow?: (sessions: number) => void;
 *   fingerprintKeys?: (owner: string) => readonly FingerprintKey[] | Promise<readonly FingerprintKey[]>
 * }} RawReadOptions */
/** @typedef {Pick<RawSegment, "client" | "sessionId" | "messageId" | "content" | "occurredAtMs">} RawCopy */

const MAX_MESSAGE_UNITS = 20_000;
const sentenceBreaks = /([.!?。！？．]+)(["'”’」』）)\]]*)|\r\n?|[\n\u2028\u2029]/gu;

/** Count the source boundaries when core has no SHA digest to run its bounded scan.
 * @param {string} content */
function exceedsSentenceCap(content) {
  // Preserve fullwidth periods and count closing quotes as separate slices,
  // as the core passage scanner does when checking both forms of a sentence.
  const text = content.split("．").map(part => part.normalize("NFKC")).join("．");
  let start = 0;
  let count = 0;
  for (const match of text.matchAll(sentenceBreaks)) {
    const boundary = match[0];
    const end = match.index + boundary.length;
    if (boundary === "." && /[A-Za-z0-9]/u.test(text.charAt(end))) continue;
    const lineBreak = /^\s/u.test(boundary);
    if (text.slice(start, lineBreak ? match.index : end).trim()) count += match[2] ? 2 : 1;
    if (count > MAX_LEGACY_PASSAGE_SENTENCES) return true;
    start = end;
  }
  return count + Number(Boolean(text.slice(start).trim())) > MAX_LEGACY_PASSAGE_SENTENCES;
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts
 * @param {Pick<RawReadOptions, "fingerprintKeys" | "hashSessionKey"> & {throwOnKeyFailure?: boolean}} options */
export function createRawFactVerdict(scope, facts, { hashSessionKey, fingerprintKeys, throwOnKeyFailure }) {
  const { owner } = scope;
  const policy = { hashSessionKey };
  const textFacts = facts.filter(({ fact }) => fact.kind === "text");
  const otherFacts = facts.filter(({ fact }) => fact.kind !== "text");
  const spans = facts.some(({ fact }) => fact.kind === "rawSpan");
  const hasHostedMac = textFacts.some(({ fact }) =>
    fact.kind === "text" && fact.text.digests.some(digest => digest.alg === "hmac" && digest.pipeline === "hosted-v1"));
  const coreMacKeys = new Set(textFacts.flatMap(({ fact }) => fact.kind === "text"
    ? fact.text.digests.filter(digest => digest.alg === "hmac" && digest.pipeline === "core").map(digest => digest.keyId) : []));
  const texts = textFacts.flatMap(({ fact }) => fact.kind === "text" ? [fact] : []);
  const passage = forgetPassageMatcher(scope, texts);
  /** @type {ReturnType<typeof forgetPassageMatcher>} */
  let positivePassage;
  const needsSentenceCap = !passage && textFacts.some(({ fact }) =>
    fact.origin === "forget" && fact.owner === owner && (fact.namespace ?? null) === scope.namespace);
  /** @type {Promise<readonly FingerprintKey[]> | undefined} */
  let keys;

  /** @param {RawCopy} segment
   * @param {"normal" | "keyless" | "keyed"} [phase]
   * @returns {Promise<"visible" | "withheld" | "unavailable">}
   */
  async function verdict({ client, sessionId, messageId, content, occurredAtMs }, phase = "normal") {
    const refused = phase !== "normal";
    /** @type {FactMatchRow} */
    const row = { type: "raw", scope, source: {
      client, sessionId, occurredAtMs: occurredAtMs === null ? null : Math.floor(occurredAtMs),
    }, sessionKeyHash: "", messageKey: messageId, startUtf16: 0, endUtf16: content.length };
    let readingKeys = false;
    try {
      if (spans) row.sessionKeyHash = hashSessionKey?.(client, sessionId) ?? "";
      for (const fact of otherFacts) {
        const match = factHidesRow(fact, row, policy);
        if (match !== false) return match === true ? "withheld" : "unavailable";
      }
      if (!textFacts.length) return "visible";
      if (content.length > MAX_MESSAGE_UNITS) return "unavailable";
      const digests = await allDigests(content);
      row.digests = digests;
      if (phase === "keyless") {
        const exact = textFacts.some(stored => factHidesRow(stored, row, { rowShingles: false }) === true);
        const positive = exact || (passage &&
          (positivePassage ??= forgetPassageMatcher(scope, texts, { failClosed: false }))?.(content));
        return positive ? "withheld" : "visible";
      }
      readingKeys = true;
      const activeKeys = await (keys ??= Promise.resolve(fingerprintKeys?.(owner) ?? []));
      readingKeys = false;
      const legacyPassages = new Map([redactV1(content), redactV1(content.normalize("NFKC"))]
        .map(text => [normalizeForHash(text), text]));
      let keyFailed = false;
      /** @param {unknown} error */
      const signingFailed = error => {
        if (!refused) throw error;
        keyFailed = true;
        return null;
      };
      for (const key of activeKeys) {
        const current = await coreDigest(content, key).catch(signingFailed);
        if (current) digests.push(current);
        if (hasHostedMac) {
          for (const text of legacyPassages.values()) {
            const value = await legacyExactMac(text, key, HOSTED_FINGERPRINT_LABELS).catch(signingFailed);
            if (value !== null) digests.push({ alg: "hmac", keyId: key.id, pipeline: "hosted-v1",
              redactionVersion: PRIVACY_REDACTION_VERSIONS.v1, value });
          }
        }
        if (refused && coreMacKeys.has(key.id)) {
          for (const [text, , redactionVersion] of textVariants(content, prepareCoreText(content))) {
            const value = await legacyExactMac(text, key, coreFingerprintLabels).catch(signingFailed);
            if (value !== null) digests.push({ alg: "hmac", keyId: key.id, pipeline: "core", redactionVersion, value });
          }
        }
      }
      const passages = new Map([content, ...legacyPassages.values(), prepareCoreText(content)]
        .map(text => [normalizeForHash(text), text]));
      /** @type {Map<string, string[][]>} */
      const shingles = new Map();
      for (const stored of textFacts) {
        const { fact } = stored;
        if (fact.kind !== "text") continue;
        const rowShingles = fact.mode === "full" && fact.text.shingles != null;
        // Exact matches take precedence, and a store with no shingle evidence keeps its digest policy.
        const exact = factHidesRow(stored, row, { rowShingles: false });
        if (exact === true) return "withheld";
        if (exact === "ineligible") {
          if (!refused) return "unavailable";
          if (fact.text.digests.some(({ keyId }) => keyId !== null)) keyFailed = true;
        }
        if (!rowShingles) continue;
        const key = activeKeys.find(({ id }) => id === fact.text.keyId);
        if (!key) {
          if (refused) {
            keyFailed = true;
            continue;
          }
          if (throwOnKeyFailure) throw new CoreError("fingerprint_unavailable");
          return "unavailable";
        }
        let values = shingles.get(key.id);
        if (!values) {
          values = (await Promise.all([...passages.values()].map(text =>
            passageShingles(text, key, HOSTED_FINGERPRINT_LABELS).catch(signingFailed)))).filter(value => value !== null);
          shingles.set(key.id, values);
        }
        for (const shingles of values) {
          const match = factHidesRow(stored, { ...row, keyId: key.id, shingles }, policy);
          if (match === true) return "withheld";
          if (match === "ineligible" && !refused) return "unavailable";
        }
      }
      if (keyFailed) throw new CoreError("fingerprint_unavailable");
      if (refused) return "visible";
      if (passage?.(content)) return "withheld";
      return needsSentenceCap && exceedsSentenceCap(content) ? "unavailable" : "visible";
    } catch (error) {
      if (refused || (throwOnKeyFailure &&
          (readingKeys || (isCoreError(error) && error.code === "fingerprint_unavailable")))) throw error;
      return "unavailable";
    }
  }

  /** @param {{ copy: RawCopy, original: boolean }[]} copies */
  verdict.matchesCopies = async copies => {
    // Settle definite evidence across the address before acting on a failed key check or cap.
    let failed = false;
    for (const phase of /** @type {const} */ (["keyless", "keyed"])) {
      for (const { copy, original } of copies) {
        try {
          if (await verdict(copy, phase) === "withheld") return true;
        } catch {
          if (!original) failed = true;
        }
      }
    }
    if (copies.some(({ copy: { content }, original }) => !original &&
      (content.length > MAX_MESSAGE_UNITS || passage?.(content) || (needsSentenceCap && exceedsSentenceCap(content))))) return true;
    if (failed) throw new CoreError("fingerprint_unavailable");
    return false;
  };
  return verdict;
}

/** @param {RawReadOptions} options */
export function createRawVisibility({ lineageSecret, hashSessionKey, fingerprintKeys, onLineageOverflow }) {
  if (!inputText(lineageSecret)) invalid();
  const captureProofs = createCaptureProofs(lineageSecret);
  /** @param {Query} query @param {string} owner @param {string[] | null} clients */
  return async function rawVisibility(query, owner, clients) {
    const scope = { owner, namespace: null };
    const facts = (await readVisibilityFacts(query, owner, { rawSpans: true }))
      .filter(({ fact }) => fact.namespace == null);
    const sessionFacts = facts.flatMap(({ fact }) => fact.kind === "session" ? [fact.session] : []);
    const { sessions, withheldClients, overflowSessions } =
      await readLineageFence(query, owner, clients, captureProofs, sessionFacts, hashSessionKey);
    if (overflowSessions) onLineageOverflow?.(overflowSessions);
    const verdict = createRawFactVerdict(scope, facts, { hashSessionKey, fingerprintKeys });

    return {
      sessions: JSON.stringify(sessions),
      withheldClients,
      /** @param {readonly RawSegment[]} segments */
      async visibleBatch(segments) {
        const result = [];
        for (const segment of segments) {
          if (await verdict(segment) === "visible") result.push(segment);
        }
        return result;
      },
    };
  };
}
