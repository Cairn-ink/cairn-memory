import { RAW_MESSAGE_MAX_UNITS } from "../../core/src/routing/card.mjs";
import {
  allDigests, CoreError, coreDigest, isCoreError, legacyExactMac, passageShingles, prepareRowMatchFact,
  PRIVACY_REDACTION_VERSIONS, redactV1,
} from "../../core/src/index.mjs";
import { prepareTrustedRowMatcher } from "../../core/src/privacy/fact-match.mjs";
import { shingleGrams, signShingleGrams } from "../../core/src/privacy/fingerprint.mjs";
import { normalizeForHash, prepareCoreText } from "../../core/src/privacy/text.mjs";
import { forgetPassageMatcher, keyedForgetPassages, MAX_LEGACY_PASSAGE_SENTENCES } from "../../core/src/privacy/legacy-passages.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";
import { isRegroupMaskMiss, maskDigest } from "./regroup-mask-cache.mjs";
import { signFilteredShingles, verifiedForgetSignatures } from "./raw-text-fingerprints.mjs";

/** @import { FactMatchRow, FingerprintKey, StoredFact } from "../../core/src/index.mjs" */
/** @import { RawSegment, Scope } from "../../core/src/ports/index.d.ts" */
/** @import { CaptureOptions } from "./capture.d.mts" */
/** @import { RawScanFingerprints } from "./raw-text-fingerprints.mjs" */
/** @typedef {Pick<CaptureOptions, "lineageSecret" | "hashSessionKey"> & {
 *   onLineageOverflow?: (sessions: number) => void;
 *   fingerprintKeys?: (owner: string) => readonly FingerprintKey[] | Promise<readonly FingerprintKey[]>;
 * }} RawReadOptions */
/** @typedef {import("./masked-judgment.d.mts").MaskedTextVerdict} MaskedTextVerdict */
/** @typedef {(check: () => Promise<MaskedTextVerdict>) => void} RawMaskQueue */
/** @typedef {Pick<RawReadOptions, "fingerprintKeys" | "hashSessionKey"> & {
 *   onLimit?: () => never,
 *   requireDigestKeys?: boolean,
 *   throwOnKeyFailure?: boolean | "forget",
 *   scanFingerprints?: RawScanFingerprints,
 *   forgetText?: string,
 *   verifyGrams?: (keys: readonly FingerprintKey[]) => Promise<ReadonlySet<string> | undefined>,
 *   maskedRead?: (content: string, keys: readonly FingerprintKey[], address?: unknown) => Promise<MaskedTextVerdict>,
 *   regroupCache?: import("./regroup-mask-cache.mjs").RegroupMaskCache,
 * }} RawFactVerdictOptions */

const TEXT_VERDICT_ENTRIES = 4_096;
const TEXT_VERDICT_UTF16 = 1_048_576;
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

/** @param {Scope} scope @param {readonly StoredFact[]} facts @param {RawFactVerdictOptions} options */
export function rawFactVerdict(scope, facts, { hashSessionKey, fingerprintKeys, throwOnKeyFailure, requireDigestKeys,
  scanFingerprints, verifyGrams, forgetText, maskedRead, regroupCache, onLimit }) {
  const { owner } = scope;
  const policy = { hashSessionKey };
  const textFacts = facts.filter(({ fact }) => fact.kind === "text");
  const otherFacts = facts.filter(({ fact }) => fact.kind !== "text");
  // Validate each fact once per verdict; every row reuses the prepared handles.
  const preparedOther = otherFacts.map(prepareRowMatchFact);
  const preparedText = textFacts.map(prepareRowMatchFact);
  const spans = facts.some(({ fact }) => fact.kind === "rawSpan");
  const hasHostedMac = textFacts.some(({ fact }) =>
    fact.kind === "text" && fact.text.digests.some(digest => digest.alg === "hmac" && digest.pipeline === "hosted-v1"));
  const texts = textFacts.flatMap(({ fact }) => fact.kind === "text" ? [fact] : []);
  const passage = forgetPassageMatcher(scope, texts, { onLimit, forgetText });
  const keyedPassage = keyedForgetPassages(scope, texts, HOSTED_FINGERPRINT_LABELS.legacyExactPrefix, undefined, onLimit);
  const full = texts.some(fact => fact.mode === "full" && !!fact.text.shingles?.length);
  // Share MACs across spellings and copies only within this batch and signing domain.
  /** @type {Map<CryptoKey, Map<string, string>>} */
  const signed = new Map();
  /** @param {string} normalized @param {FingerprintKey} key */
  async function batchShingles(normalized, key) {
    const cache = signed.get(key.signingKey) ?? new Map();
    signed.set(key.signingKey, cache);
    const grams = shingleGrams(normalized);
    const missing = [...grams].filter(gram => !cache.has(gram));
    const values = await signShingleGrams(missing, key, HOSTED_FINGERPRINT_LABELS);
    // Other spellings can fill the shared cache while signing. Keep each
    // result paired with its original miss, including beyond the cache cap.
    const fresh = new Map(missing.map((gram, i) => [gram, values[i]]));
    for (const [gram, value] of fresh) {
      if (cache.size >= 32_768) break;
      cache.set(gram, value);
    }
    return [...grams].map(gram => /** @type {string} */ (cache.get(gram) ?? fresh.get(gram)));
  }
  const preparedPassage = maskedRead && regroupCache?.legacyPassage;
  const passageKey = passage && preparedPassage && maskDigest([owner, scope.namespace, texts]);
  /** @type {ReturnType<typeof forgetPassageMatcher>} */
  let positivePassage;
  const needsSentenceCap = !passage && textFacts.some(({ fact }) =>
    fact.origin === "forget" && fact.owner === owner && (fact.namespace ?? null) === scope.namespace);
  /** @type {Promise<readonly FingerprintKey[]> | undefined} */
  let keys;
  /** @type {ReturnType<NonNullable<RawFactVerdictOptions["verifyGrams"]>> | undefined} */
  let verifiedGrams;
  /** @type {Map<string, "visible" | "withheld" | "unavailable">} */
  const textVerdicts = new Map();
  let memoLength = 0;

  const checkMask = maskedRead && (async (/** @type {string} */ content, /** @type {readonly FingerprintKey[]} */ keys,
    /** @type {unknown} */ address) => {
    try {
      return await maskedRead(content, keys, address);
    } catch (error) {
      if (isRegroupMaskMiss(error)) throw error;
      return "unavailable";
    }
  });

  /** @param {() => Promise<MaskedTextVerdict>} check @param {RawMaskQueue} [queue] */
  async function resolveMask(check, queue) {
    if (queue) {
      queue(check);
      return "visible";
    }
    const result = await check();
    return result === "clear" ? "visible" : result === "masked" ? "withheld" : "unavailable";
  }

  /** @param {Pick<RawSegment, "client" | "sessionId" | "messageId" | "content" | "occurredAtMs"> & Partial<Pick<RawSegment, "ref">>} segment
   * @param {boolean} [positiveOnly]
   * @param {boolean} [recover]
   * @param {RawMaskQueue} [queue]
   * @returns {Promise<"visible" | "withheld" | "unavailable">}
   */
  return async function verdict({ ref, client, sessionId, messageId, content, occurredAtMs }, positiveOnly = false, recover = false, queue) {
    /** @type {FactMatchRow} */
    const row = { type: "raw", scope, source: {
      client, sessionId, occurredAtMs: occurredAtMs === null ? null : Math.floor(occurredAtMs),
    }, sessionKeyHash: "", messageKey: messageId, startUtf16: 0, endUtf16: content.length };
    const address = checkMask && [ref?.id, client, sessionId, messageId];
    let readingKeys = false;
    let missingSigner = false;
    try {
      if (spans) row.sessionKeyHash = hashSessionKey?.(client, sessionId) ?? "";
      const matchOther = preparedOther.length ? prepareTrustedRowMatcher(row, policy) : undefined;
      for (const fact of preparedOther) {
        const match = /** @type {NonNullable<typeof matchOther>} */ (matchOther)(fact);
        if (match !== false) return match === true ? "withheld" : "unavailable";
      }
      if (!textFacts.length) return checkMask ? await resolveMask(() => checkMask(content, [], address), queue) : "visible";
      if (content.length > RAW_MESSAGE_MAX_UNITS) return "unavailable";
      // The text checks depend only on the content for a Raw row, so equal copies share one verdict.
      const queuedMask = queue && checkMask;
      const memoKey = recover ? undefined : (queuedMask ? "queued:" : "") + (positiveOnly ? "positive:" : "any:") + content;
      const remembered = memoKey === undefined ? undefined : textVerdicts.get(memoKey);
      if (remembered !== undefined) {
        if (remembered === "visible" && queuedMask) queue(() => Promise.resolve(keys ?? []).then(active => queuedMask(content, active, address)));
        return remembered;
      }
      const result = await (async () => {
        const shared = scanFingerprints?.(content);
        const digests = shared ? [...await shared.aliases()] : await allDigests(content);
        readingKeys = true;
        // Recovery may use the earlier read, including a rejected read, but cannot start one.
        const activeKeys = recover ? await keys?.catch(() => []) ?? [] :
          await (keys ??= Promise.resolve(fingerprintKeys?.(owner) ?? []));
        readingKeys = false;
        const legacyPassages = new Map((full || hasHostedMac ? [redactV1(content), redactV1(content.normalize("NFKC"))] : [])
          .map(text => [normalizeForHash(text), text]));
        for (const key of activeKeys) {
          const core = shared ? shared.core(key) : coreDigest(content, key);
          const digest = await (recover ? core.catch(() => null) : core);
          if (digest) digests.push(digest);
          if (hasHostedMac) {
            for (const text of legacyPassages.values()) {
              const sign = shared ? shared.legacyExact(text, key, HOSTED_FINGERPRINT_LABELS) :
                legacyExactMac(text, key, HOSTED_FINGERPRINT_LABELS);
              const value = await (recover ? sign.catch(() => null) : sign);
              if (value !== null) digests.push({ alg: "hmac", keyId: key.id, pipeline: "hosted-v1",
                redactionVersion: PRIVACY_REDACTION_VERSIONS.v1,
                value });
            }
          }
        }
        row.digests = digests;
        const matchExact = prepareTrustedRowMatcher(row, { rowShingles: false });
        const passages = new Map(full ? [content, prepareCoreText(content)]
          .map(text => /** @type {const} */ ([normalizeForHash(text), text])) : []);
        for (const [normalized, text] of legacyPassages) passages.set(normalized, text);
        /** @type {Map<string, string[][]>} */
        const shingles = new Map();
        /** @type {WeakMap<string[], ReturnType<typeof prepareTrustedRowMatcher>>} */
        const shingleMatchers = new WeakMap();
        for (const [index, stored] of textFacts.entries()) {
          const { fact } = stored;
          const prepared = preparedText[index];
          if (fact.kind !== "text") continue;
          const rowShingles = fact.mode === "full" && !!fact.text.shingles?.length;
          // Exact matches take precedence, and a store with no shingle evidence keeps its digest policy.
          // Preserve fact order. An earlier missing signer must still abort a refused
          // import even when a later digest would prove a match.
          const exact = matchExact(prepared);
          if (exact === true) return "withheld";
          if (requireDigestKeys && fact.text.digests.some(d => d.alg === "hmac" &&
            !activeKeys.some(key => key.id === d.keyId))) return "unavailable";
          const key = rowShingles ? activeKeys.find(({ id }) => id === fact.text.keyId) : undefined;
          // A fact with only keyed digests cannot even reach a comparable exact verdict without its signer.
          if (rowShingles && !key && throwOnKeyFailure === "forget" && !positiveOnly && !recover) {
            missingSigner = true;
            throw new CoreError("forget_key_unavailable");
          }
          if (!recover && exact === "ineligible") return "unavailable";
          if (!rowShingles) continue;
          if (!key) {
            if (recover) continue;
            if (throwOnKeyFailure === true && !positiveOnly) throw new CoreError("fingerprint_unavailable");
            return "unavailable";
          }
          let values = shingles.get(key.id);
          if (!values) {
            const grams = verifyGrams ? await (verifiedGrams ??= verifyGrams(activeKeys)) : undefined;
            values = (await Promise.all([...passages].map(([normalized, text]) => {
              const sign = shared ? shared.shingles(normalized, key, HOSTED_FINGERPRINT_LABELS, grams) : grams ?
                signFilteredShingles(normalized, key, HOSTED_FINGERPRINT_LABELS, grams) :
                throwOnKeyFailure === true ? batchShingles(normalized, key) :
                passageShingles(text, key, HOSTED_FINGERPRINT_LABELS);
              return recover ? sign.catch(() => null) : sign;
            }))).filter(value => value !== null);
            shingles.set(key.id, values);
          }
          for (const shingles of values) {
            let matchShingles = shingleMatchers.get(shingles);
            if (!matchShingles) {
              matchShingles = prepareTrustedRowMatcher({ ...row, keyId: key.id, shingles }, policy);
              shingleMatchers.set(shingles, matchShingles);
            }
            const match = matchShingles(prepared);
            if (match === true) return "withheld";
            if (!recover && match === "ineligible") return "unavailable";
          }
        }
        // Only a proven boundary hit is withheld. The existing resource checks below
        // own unavailable, which admission denies but a positive-only scan must ignore.
        const boundary = await keyedPassage?.(content, activeKeys, false,
          verifiedGrams && verifiedForgetSignatures(await verifiedGrams));
        if (boundary === true) return "withheld";
        if (boundary === "unavailable") return "unavailable";
        const matchPassage = positiveOnly && passage
          ? (positivePassage ??= forgetPassageMatcher(scope, texts, { failClosed: false, forgetText })) : passage;
        if (matchPassage) {
          const withheld = passageKey && !positiveOnly
            ? preparedPassage(passageKey, content, () => matchPassage(content)) : matchPassage(content);
          if (withheld) return "withheld";
        }
        if (needsSentenceCap && exceedsSentenceCap(content)) return "unavailable";
        if (!checkMask) return "visible";
        return resolveMask(() => checkMask(content, activeKeys, address), queue);
      })();
      if (memoKey !== undefined && textVerdicts.size < TEXT_VERDICT_ENTRIES &&
          memoLength + content.length <= TEXT_VERDICT_UTF16) {
        textVerdicts.set(memoKey, result);
        memoLength += content.length;
      }
      return result;
    } catch (error) {
      if (isRegroupMaskMiss(error)) throw error;
      if (!positiveOnly) {
        if (throwOnKeyFailure === "forget") {
          if (missingSigner) throw error;
          if (readingKeys) throw new CoreError("forget_key_unavailable");
        }
        if (throwOnKeyFailure === true &&
            (readingKeys || (isCoreError(error) && error.code === "fingerprint_unavailable"))) throw error;
      }
      return "unavailable";
    }
  };
}
