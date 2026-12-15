import { CoreError } from "../errors.mjs";
import { factHidesRow } from "../privacy/fact-match.mjs";
import {
  coreFingerprintLabels, fingerprintLegacyCapture, fingerprintMemoryPassages, fingerprintSigningKeyProbe, sha256Hex,
  textVariants, validateFingerprintLabels, validateFingerprintSigningKey,
} from "../privacy/fingerprint.mjs";
import { PRIVACY_REDACTION_VERSIONS } from "../privacy/redact.mjs";
import { normalizeForHash, prepareCoreText, prepareHostedCaptureText } from "../privacy/text.mjs";
import { hasMaskEvidence, withProjectedDigests } from "../privacy/mask-evidence.mjs";
import { prepareMaskedShaRead } from "../privacy/legacy-passages.mjs";
import { passageWithholding, prepareMaskedTextRead, preparePassageWithholding, requiresLegacyMacDomain, snapshotReader } from "../privacy/withholds.mjs";
import { validateSuppressionFact } from "../suppression-fact.mjs";
import { buildDocumentCard } from "./card.mjs";

/** @import { ItemRef, Scope } from "../ports/common.d.ts" */
/** @import { PassageFingerprint } from "../ports/privacy.d.ts" */
/** @import { TextDigest, TextFact } from "../suppression-fact.mjs" */
/** @import { DocumentCardFingerprintCache, DocumentCardHiddenReason, DocumentCardRowDropReason, DocumentCardSourceWithheldInput, DocumentCardStalenessInput, DocumentCardTransientDisposition, DocumentCardVisibility, DocumentCardVisibilityCardInput, DocumentCardVisibilityInput, DocumentCardVisibilityOptions, DocumentCardVisibilityRequest, LoadDocumentCardVisibility, PreparedDocumentCardVisibility, StaleReplacement, StaleReplacementInput } from "./visibility.mjs" */

/** @param {unknown} value @returns {value is string} */
const nonempty = (value) => typeof value === "string" && value.length > 0;

/** @param {Scope | undefined} scope @returns {scope is Scope} */
const validScope = (scope) => nonempty(scope?.owner) && (scope.namespace === null || nonempty(scope.namespace));

/** @param {unknown} value @returns {value is number} */
const natural = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** @param {DocumentCardHiddenReason} reason @param {Exclude<NonNullable<DocumentCardVisibility["disposition"]>, "visible">} [disposition]
 * @returns {DocumentCardVisibility} */
const hidden = (reason, disposition = "original-hidden") =>
  Object.defineProperty({ visible: false, reason }, "disposition", { value: disposition });

/** @returns {DocumentCardVisibility} */
const shown = () => Object.defineProperty({ visible: true, reason: null }, "disposition", { value: "visible" });

/** @typedef {ReturnType<typeof documentCardVisible.maskedForRequest>} MaskedCardCheck */

/** @typedef {NonNullable<DocumentCardVisibilityInput["legacyFingerprint"]>} LegacyFingerprint */

/** @param {TextDigest} digest */
const isLegacyMac = (digest) => digest.alg === "hmac" && digest.pipeline !== "core";

/** @param {LegacyFingerprint} input @returns {LegacyFingerprint | null} */
function snapshotLegacyFingerprint(input) {
  const { field } = snapshotReader();
  const labels = validateFingerprintLabels(field(input, "labels"));
  const key = field(input, "key");
  if (!key || typeof key !== "object" || Array.isArray(key)) return null;
  const id = field(key, "id");
  if (typeof id !== "string" || !/^[0-9a-f]{16}$/u.test(id)) return null;
  const signingKey = /** @type {CryptoKey} */ (field(key, "signingKey"));
  return { key: { id, signingKey }, labels };
}

/** @param {string} text @param {LegacyFingerprint} legacy
 * @returns {Promise<import("../ports/privacy.d.ts").PassageFingerprint[]>} */
async function legacyCardPassages(text, { key, labels }) {
  const spellings = textVariants(text, prepareCoreText(text));
  spellings.push([prepareHostedCaptureText(text), "hosted-v1", PRIVACY_REDACTION_VERSIONS.hostedCurrent]);
  /** @type {Map<string, Set<number>>} */
  const variants = new Map();
  for (const [spelling, , version] of spellings) {
    const versions = variants.get(spelling) ?? new Set();
    versions.add(version);
    variants.set(spelling, versions);
  }

  /** @type {Map<string, ReturnType<typeof fingerprintLegacyCapture>>} */
  const signatures = new Map();
  // Reuse signing work for identical bytes while keeping each spelling's version set.
  /** @param {string} input @param {string} signedText */
  function sign(input, signedText) {
    const existing = signatures.get(signedText);
    if (existing) return existing;
    const pending = fingerprintLegacyCapture(input, key, labels);
    signatures.set(signedText, pending);
    return pending;
  }

  const signed = await Promise.all(Array.from(variants).flatMap(([spelling, versions]) => {
    const normalized = normalizeForHash(spelling);
    const normalizedAgain = normalizeForHash(normalized);
    const candidates = [sign(spelling, normalized)];
    // Hosted forget signs stored text. Older card lookups signed already normalized text.
    if (normalizedAgain !== normalized) candidates.push(sign(normalized, normalizedAgain));
    return candidates.map(async candidate => ({ ...await candidate, versions }));
  }));
  const passages = new Map();
  for (const { text_hmac, shingles, key_id: keyId, versions } of signed) {
    const redactionVersions = [...versions].sort((a, b) => a - b);
    const identity = `${text_hmac}:${keyId}:${redactionVersions.join(",")}`;
    if (passages.has(identity)) continue;
    const digests = redactionVersions.map((redactionVersion) =>
      /** @satisfies {TextDigest} */ ({ alg: "hmac", value: text_hmac, pipeline: "hosted-v1", redactionVersion, keyId }));
    passages.set(identity, { digests, shingles, keyId });
  }
  const retained = [...passages.values()];
  // Compare every exact alias before checking each spelling's own shingles.
  const digests = retained.flatMap(passage => passage.digests);
  return retained.map(({ shingles, keyId }) => ({ digests, shingles, keyId }));
}

/** @typedef {(text: string, key: DocumentCardVisibilityInput["fingerprintKey"], legacy?: LegacyFingerprint) => Promise<PassageFingerprint[]>} FingerprintText */

/** @type {FingerprintText} */
function fingerprintText(text, key, legacy) {
  return legacy ? legacyCardPassages(text, legacy) : fingerprintMemoryPassages(text, prepareCoreText(text), key ?? null);
}

/** @typedef {{ entries: number; estimatedBytes: number }} FingerprintCacheUsage */

/** @type {WeakMap<DocumentCardFingerprintCache, FingerprintText & { usage: () => FingerprintCacheUsage }>} */
const fingerprintCaches = new WeakMap();
const fingerprintVersions = Object.values(PRIVACY_REDACTION_VERSIONS);
const defaultFingerprintCacheBytes = 16 * 1024 * 1024;

/** @internal Share equal shingle strings and estimate the retained entry.
 * @param {string} identity @param {string | null} probeMac @param {PassageFingerprint[]} passages
 */
export function estimateDocumentCardFingerprintEntryBytes(identity, probeMac, passages) {
  /** @param {string | null} value */
  const stringBytes = value => value === null ? 0 : 64 + 2 * value.length;
  // Reserve room for array headers, unused capacity and wide reference slots.
  /** @param {readonly unknown[]} array */
  const arrayBytes = array => 256 + 24 * array.length;
  // The entry, Map and WeakMap slots, including spare capacity and signer bookkeeping.
  let bytes = 512 + stringBytes(identity) + stringBytes(probeMac) + arrayBytes(passages);
  const arrays = new Set();
  /** @type {Map<string, string> | null} */
  const shingleStrings = passages.length > 1 ? new Map() : null;
  // The two card fingerprint paths never request retained-key evidence.
  for (const { digests, shingles, keyId } of passages) {
    bytes += 128 + stringBytes(keyId);
    if (!arrays.has(digests)) {
      arrays.add(digests);
      bytes += arrayBytes(digests);
      for (const digest of digests) bytes += 128 + stringBytes(digest.value) + stringBytes(digest.keyId);
    }
    if (shingles && !arrays.has(shingles)) {
      arrays.add(shingles);
      bytes += arrayBytes(shingles);
      for (let index = 0; index < shingles.length; index++) {
        const shingle = shingles[index];
        if (shingleStrings) {
          const shared = shingleStrings.get(shingle);
          if (shared !== undefined) {
            shingles[index] = shared;
            continue;
          }
          shingleStrings.set(shingle, shingle);
        }
        bytes += stringBytes(shingle);
      }
    }
  }
  return bytes;
}

/** @internal Actual admission counters for the heap qualification.
 * @param {DocumentCardFingerprintCache} cache
 */
export function inspectDocumentCardFingerprintCache(cache) {
  return fingerprintCaches.get(cache)?.usage();
}

/** @param {string} text */
function hashCardText(text) {
  // Preserve exact UTF-16 code units, including unpaired surrogates.
  const bytes = new Uint8Array(text.length * 2);
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    bytes[index * 2] = unit & 0xff;
    bytes[index * 2 + 1] = unit >>> 8;
  }
  return sha256Hex(bytes);
}

/** @param {{ maxEntries?: number; maxBytes?: number }} [options] @returns {DocumentCardFingerprintCache} */
export function createDocumentCardFingerprintCache({ maxEntries = 10_000, maxBytes = defaultFingerprintCacheBytes } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new CoreError("invalid_input");
  const maxEntryBytes = Math.floor(maxBytes / 4);
  const cache = /** @type {DocumentCardFingerprintCache} */ (Object.freeze({}));
  /** @type {Map<string, { passages: PassageFingerprint[]; probeMac: string | null; bytes: number }>} */
  const entries = new Map();
  /** @type {WeakMap<CryptoKey, number>} */
  const signingKeys = new WeakMap();
  let nextSigningKey = 0;
  let estimatedBytes = 0;
  /** @type {FingerprintText} */
  const memo = async (text, key, legacy) => {
    const active = legacy?.key ?? key;
    const labels = legacy?.labels ?? coreFingerprintLabels;
    let textHash;
    let id = null;
    let signingKey = null;
    try {
      textHash = await hashCardText(text);
      if (active != null) {
        const { field } = snapshotReader();
        id = field(active, "id");
        signingKey = /** @type {CryptoKey} */ (field(active, "signingKey"));
        // Unusual keys still use the original fingerprint path.
        if (typeof id !== "string" || !/^[0-9a-f]{16}$/u.test(id) || !signingKey || typeof signingKey !== "object" ||
            active.id !== id || active.signingKey !== signingKey) return fingerprintText(text, key, legacy);
      }
    } catch {
      return fingerprintText(text, key, legacy);
    }
    /** @param {number | null} signer */
    const identityFor = signer => JSON.stringify([legacy ? "legacy" : "core", id, signer,
      labels.keyIdDomain, labels.legacyExactPrefix, labels.shingleKeyPrefix, fingerprintVersions, textHash]);
    const sameSigningKey = () => !signingKey || (active?.id === id && active.signingKey === signingKey);
    let probeMac;
    try {
      // The probe detects changes that affect the fixed input. A provider can still vary by payload.
      probeMac = signingKey ? await fingerprintSigningKeyProbe(signingKey) : null;
      const signer = signingKey ? signingKeys.get(signingKey) : null;
      const cached = signer === undefined ? undefined : entries.get(identityFor(signer));
      if (cached && cached.probeMac === probeMac && sameSigningKey()) {
        return cached.passages;
      }
    } catch {
      // Recompute to preserve the ordinary result if the probe fails.
    }
    const passages = await fingerprintText(text, key, legacy);
    try {
      // Only retain a computation bracketed by the same signing behavior.
      if (probeMac === undefined || (signingKey && await fingerprintSigningKeyProbe(signingKey) !== probeMac) ||
          !sameSigningKey()) return passages;
      const signer = signingKey ? signingKeys.get(signingKey) : null;
      const identity = identityFor(signer === undefined ? nextSigningKey + 1 : signer);
      const previous = entries.get(identity);
      if (!previous && entries.size >= maxEntries) return passages;
      const bytes = estimateDocumentCardFingerprintEntryBytes(identity, probeMac, passages);
      const otherBytes = estimatedBytes - (previous?.bytes ?? 0);
      // Keep earlier admissions across sequential scans larger than either limit.
      if (bytes > maxEntryBytes || bytes > maxBytes - otherBytes) return passages;
      // Copy the short key ID so a caller's sliced string cannot retain a large parent.
      const retainedId = id === null ? null : Array.from(id).join("");
      for (const passage of passages) {
        if (passage.keyId !== null && passage.keyId !== id) return passages;
        if (passage.keyId !== null) passage.keyId = retainedId;
        for (const digest of passage.digests) {
          if (digest.keyId !== null && digest.keyId !== id) return passages;
          if (digest.keyId !== null) digest.keyId = retainedId;
        }
      }
      if (signingKey && signer === undefined) signingKeys.set(signingKey, ++nextSigningKey);
      entries.set(identity, { passages, probeMac, bytes });
      estimatedBytes = otherBytes + bytes;
    } catch {
      // A cache-only failure leaves the ordinary fingerprint result usable.
    }
    return passages;
  };
  fingerprintCaches.set(cache, Object.assign(memo, { usage: () => ({ entries: entries.size, estimatedBytes }) }));
  return cache;
}

/** @typedef {{ scope: Scope; plans: ReturnType<typeof prepareTextPlans>; masked?: MaskedCardCheck }} PreparedRequest */

/** @param {DocumentCardVisibilityRequest} request @returns {PreparedRequest | undefined} */
function snapshotVisibilityRequest(request) {
  try {
    const { requestedScope } = request;
    const scope = { owner: requestedScope.owner, namespace: requestedScope.namespace };
    const plans = prepareTextPlans(request, scope);
    return { scope, plans, masked: maskedCardCheck(request, scope, plans?.facts) };
  } catch { /* A missing scope has no definite verdict. */ }
}

/** @param {DocumentCardVisibilityRequest} request @returns {PreparedDocumentCardVisibility} */
export function prepareDocumentCardVisibility(request) {
  const snapshot = snapshotVisibilityRequest(request);
  return Object.freeze({
    /** @type {PreparedDocumentCardVisibility["visible"]} */
    visible(input, options) {
      return snapshot ? evaluateCardVisibility(input, options, snapshot) : Promise.resolve(hidden("uncertain"));
    },
  });
}

/** @param {DocumentCardVisibilityInput} input @param {DocumentCardVisibilityOptions} [options]
 * @returns {Promise<DocumentCardVisibility>} */
export function documentCardVisible(input, options) {
  return evaluateCardVisibility(input, options);
}

/** @param {DocumentCardVisibilityCardInput & Partial<DocumentCardVisibilityRequest>} input
 * @param {DocumentCardVisibilityOptions} [options] @param {PreparedRequest} [request] */
async function evaluateCardVisibility(input, { definiteOnly = false, fingerprints } = {}, request) {
  const memo = (fingerprints && fingerprintCaches.get(fingerprints)) || fingerprintText;
  const verdict = await readCardVisibility(input, false, request, memo);
  if (!definiteOnly) {
    return verdict.visible
      ? maskedCardVisibility(input, request ? request.masked : documentCardVisible.maskedForRequest(/** @type {DocumentCardVisibilityRequest} */ (input)))
      : verdict;
  }
  if (verdict.visible) return verdict;
  const evidence = await readCardVisibility(input, true, request, memo);
  if (evidence.reason === "text_withheld") return evidence;
  if (verdict.reason === "source_memory_corrected") {
    return evidence.reason === "source_withheld" || evidence.reason === "source_memory_forgotten" ||
      evidence.reason === "source_memory_not_visible" ? evidence : hidden("uncertain");
  }
  if (verdict.reason !== "text_withheld" && verdict.reason !== "source_memory_not_visible") return verdict;
  return evidence.reason === verdict.reason ? verdict : hidden("uncertain");
}

// Let packaged adapters use their existing audited routing import for batches.
documentCardVisible.forRequest = function forRequest(/** @type {DocumentCardVisibilityRequest} */ request) {
  /** @type {PreparedRequest | undefined} */
  let prepared;
  /** @type {FingerprintText | undefined} */
  let memo;
  /** @type {VisibilityBatch} */
  const batch = {
    get requestedScope() { return request.requestedScope; },
    authored(input, { owner, namespace }) {
      if (prepared?.scope.owner !== owner || prepared.scope.namespace !== namespace) {
        const scope = { owner, namespace };
        prepared = { scope, plans: prepareTextPlans(request, scope) };
      }
      memo ??= fingerprintCaches.get(createDocumentCardFingerprintCache()) ?? fingerprintText;
      return authoredTextVisibility(input, false, prepared, memo);
    },
  };
  /** @type {MaskedCardCheck | undefined} */
  let masked;
  /** @param {DocumentCardVisibilityCardInput} input */
  return async input => {
    const verdict = await readCardVisibility(input, false, undefined, fingerprintText, batch);
    if (!verdict.visible) return verdict;
    masked ??= documentCardVisible.maskedForRequest(request);
    return maskedCardVisibility(input, masked);
  };
};

/** @param {DocumentCardVisibilityCardInput} input @param {MaskedCardCheck} [check] */
async function maskedCardVisibility({ card, sourceDisposition }, check) {
  const messageBacked = card.origin === "router" || card.origin === undefined;
  if (sourceDisposition) {
    try {
      const disposition = typeof sourceDisposition === "function" ? await sourceDisposition() : sourceDisposition;
      if (disposition && (messageBacked || disposition === "masked-only" || disposition === "unavailable")) {
        return hidden("source_withheld", disposition);
      }
    } catch {
      return hidden("source_withheld", "unavailable");
    }
  }
  const disposition = await check?.(card);
  return disposition ? hidden(messageBacked ? "source_withheld" : "text_withheld", disposition) : shown();
}

/** @param {DocumentCardVisibilityRequest} request @param {Scope} scope @param {readonly TextFact[] | null} [facts] */
function maskedCardCheck(request, scope, facts = request.maskedTextKeys ? validateScopedTextFacts(request.textFacts, scope) : null) {
  const loadKeys = request.maskedTextKeys;
  if (!loadKeys || !facts?.some(hasMaskEvidence)) return undefined;
  /** @type {ReturnType<typeof loadKeys> | undefined} */
  let keys;
  /** @type {ReturnType<typeof prepareMaskedTextRead> | undefined} */
  let prepared;
  /** @type {MaskedCardCheck} */
  return async ({ title, body }) => {
    if (typeof body !== "string") return;
    const texts = typeof title === "string" ? [title, body] : [body];
    try {
      const read = await (prepared ??= prepareMaskedTextRead(scope, facts, () => keys ??= loadKeys(),
        { allOrigins: true, legacyPassages: false }));
      const { outcome, plan } = await read(texts);
      const result = outcome === "clear"
        ? prepareMaskedShaRead(scope, facts, { fingerprintKey: (await keys)?.fingerprintKey, plan, allOrigins: true })(texts)
        : outcome;
      if (result !== "clear") return result === "masked" ? "masked-only" : "unavailable";
    } catch {
      return "unavailable";
    }
  };
}

documentCardVisible.maskedForRequest = function maskedForRequest(/** @type {DocumentCardVisibilityRequest} */ request) {
  return maskedCardCheck(request, request.requestedScope) ?? (async () => undefined);
};

/** @typedef {{ requestedScope: Scope; authored: (input: DocumentCardVisibilityCardInput, scope: Scope) => Promise<DocumentCardVisibility> }} VisibilityBatch */

/** @param {DocumentCardVisibilityCardInput & Partial<DocumentCardVisibilityRequest>} input @param {boolean} definiteOnly
 * @param {PreparedRequest | undefined} request @param {FingerprintText} memo @param {VisibilityBatch} [batch]
 * @returns {Promise<DocumentCardVisibility>} */
async function readCardVisibility(input, definiteOnly, request, memo, batch) {
  try {
    const { card } = input;
    const requestedScope = request ? request.scope : batch ? batch.requestedScope : input.requestedScope;
    const { memoryStates, sourceWithheld } = input;
    const { field, array } = snapshotReader();
    if (!nonempty(card?.id) || !validScope(card.scope) || !validScope(requestedScope)) return hidden("uncertain");
    if (card.scope.owner !== requestedScope.owner || card.scope.namespace !== requestedScope.namespace) {
      return hidden("scope_mismatch");
    }
    const { origin, sourceMessage, canonicalSessionKey } = card;
    const messageBacked = origin === "router" || origin === undefined;
    if (!messageBacked && ((origin !== "import" && origin !== "manual") || sourceMessage !== null)) {
      return hidden("uncertain");
    }
    // Definite text evidence can establish erasure even when the link state is uncertain.
    const textEvidence = definiteOnly && !messageBacked ? await authoredTextVisibility(input, true, request, memo) : null;
    if (textEvidence?.reason === "text_withheld") return textEvidence;
    if (messageBacked && sourceWithheld === true) return hidden("source_withheld");
    if (!Array.isArray(card.sourceMemories) ||
        ((messageBacked || card.sourceMemories.length > 0) && typeof memoryStates?.get !== "function")) {
      return hidden("uncertain");
    }

    if (messageBacked) {
      if (sourceWithheld !== false || !nonempty(sourceMessage?.client) || !nonempty(sourceMessage.sessionId) ||
          !nonempty(sourceMessage.messageId) || !nonempty(canonicalSessionKey)) return hidden("uncertain");
      // The builder owns the ID recipe. A fixed body lets it compute the ID without reading stored text.
      const expected = await buildDocumentCard(
        { id: sourceMessage.messageId, role: "user", content: "." },
        { scope: requestedScope, client: sourceMessage.client, canonicalSessionKey },
      );
      if (!expected.card) return hidden("uncertain");
      if (expected.card.id !== card.id) return hidden("id_mismatch");
    }

    for (const source of card.sourceMemories) {
      if (!nonempty(source?.id) || !natural(source.revision)) return hidden("uncertain");
      const state = memoryStates.get(source.id);
      if (state === undefined) return hidden("source_memory_missing");
      if (state === null || typeof state !== "object" || Array.isArray(state)) return hidden("uncertain");
      const status = field(state, "status");
      switch (status) {
        case "forgotten":
          return hidden("source_memory_forgotten");
        case "suppressed":
          return hidden("source_memory_not_visible");
        case "unknown":
          return hidden(definiteOnly ? "uncertain" : "source_memory_not_visible");
        case "historical":
        case "visible": {
          const revision = field(state, "revision");
          const unresolvedCorrection = field(state, "unresolvedCorrection");
          if (!natural(revision) || source.revision > revision ||
              (unresolvedCorrection !== undefined && typeof unresolvedCorrection !== "boolean")) return hidden("uncertain");
          const correctedRevisions = array(field(state, "correctedRevisions"), replaced => {
            if (!natural(replaced) || replaced >= revision) throw new TypeError("Invalid corrected revision");
            return replaced;
          });
          if (!correctedRevisions) return hidden("uncertain");
          if (unresolvedCorrection || correctedRevisions.includes(source.revision)) {
            if (!definiteOnly) return hidden("source_memory_corrected");
          } else if (!messageBacked && (status !== "visible" || revision !== source.revision)) {
            return hidden(definiteOnly ? "uncertain" : "source_memory_not_visible");
          }
          break;
        }
        default:
          return hidden("uncertain");
      }
    }

    if (!messageBacked) {
      if (batch) return await batch.authored(input, requestedScope);
      return textEvidence ?? await authoredTextVisibility(input, false, request, memo);
    }
    return shown();
  } catch {
    return hidden("uncertain");
  }
}

/** @param {DocumentCardVisibilityRequest["textFacts"]} textFacts @param {Scope} scope */
function validateScopedTextFacts(textFacts, scope) {
  const facts = snapshotReader().array(textFacts, validateSuppressionFact);
  return facts?.every(fact => fact.kind === "text" && fact.owner === scope.owner &&
    (fact.namespace ?? null) === scope.namespace) ? facts : null;
}

/** @param {Pick<DocumentCardVisibilityRequest, "textFacts" | "legacyFingerprint">} request @param {Scope} scope */
async function readTextFacts({ textFacts, legacyFingerprint }, scope) {
  const facts = validateScopedTextFacts(textFacts, scope);
  if (!facts) return null;
  const legacy = legacyFingerprint === undefined ? undefined : snapshotLegacyFingerprint(legacyFingerprint);
  if (legacy === null) return null;
  if (legacy) await validateFingerprintSigningKey(legacy.key.signingKey);
  return { facts, legacy };
}

/** @param {readonly TextFact[]} facts @param {LegacyFingerprint | undefined} legacy @param {boolean} definiteOnly */
function splitTextFacts(facts, legacy, definiteOnly) {
  let uncertain = !legacy && facts.some(requiresLegacyMacDomain);
  if (uncertain && !definiteOnly) return null;
  const legacyFacts = [];
  if (!legacy && !definiteOnly) return { coreFacts: facts, legacyFacts, uncertain };
  const coreFacts = [];
  for (const fact of facts) {
    const legacyDigests = fact.text.digests.filter(isLegacyMac);
    if (legacyDigests.length === 0) {
      coreFacts.push(fact);
      continue;
    }
    // A fact with aliases in both domains participates in both comparisons.
    const comparable = legacy ? legacyDigests.filter(digest => digest.keyId === legacy.key.id) : [];
    if (comparable.length !== legacyDigests.length) {
      if (!definiteOnly) return null;
      uncertain = true;
    }
    if (comparable.length > 0) legacyFacts.push(withProjectedDigests(fact, comparable));
    const coreDigests = fact.text.digests.filter(digest => !isLegacyMac(digest));
    if (coreDigests.length > 0) coreFacts.push(withProjectedDigests(fact, coreDigests));
  }
  return { coreFacts, legacyFacts, uncertain };
}

/** @param {ReturnType<typeof splitTextFacts>} split @param {boolean} prepared @param {number} [threshold] */
function textMatchPlan(split, prepared, threshold) {
  if (!split) return null;
  const { coreFacts, legacyFacts, uncertain } = split;
  /** @param {readonly TextFact[]} facts @param {number} [cutoff] */
  function matcher(facts, cutoff) {
    if (!facts.length) return null;
    return prepared ? preparePassageWithholding(facts, cutoff) :
      (/** @type {PassageFingerprint[]} */ passages) => passageWithholding(passages, facts, cutoff);
  }
  return { uncertain, core: matcher(coreFacts), legacy: matcher(legacyFacts, threshold) };
}

/** @param {DocumentCardVisibilityRequest} request @param {Scope} scope */
function prepareTextPlans(request, scope) {
  try {
    const { textFacts, fingerprintKey, legacyFingerprint } = request;
    const facts = validateScopedTextFacts(textFacts, scope);
    if (!facts) return null;
    const legacy = legacyFingerprint === undefined ? undefined : snapshotLegacyFingerprint(legacyFingerprint);
    if (legacy === null) return null;
    const mode = (/** @type {boolean} */ definiteOnly) => {
      try {
        const split = splitTextFacts(facts, legacy, definiteOnly);
        return textMatchPlan(split, true, split?.legacyFacts.length ? request.containmentThreshold : undefined);
      } catch {
        return undefined;
      }
    };
    const normal = mode(false), definite = mode(true);
    let key = null;
    try {
      if (fingerprintKey != null) key = { id: fingerprintKey.id, signingKey: fingerprintKey.signingKey };
    } catch {
      // Key fields are only needed when computing core fingerprints.
      return { facts, legacy, normal, definite, get key() { throw new TypeError("Unreadable fingerprint key"); } };
    }
    return { facts, legacy, normal, definite, key };
  } catch {
    return null;
  }
}

/** @param {DocumentCardVisibilityCardInput & Partial<DocumentCardVisibilityRequest>} input @param {boolean} definiteOnly
 * @param {PreparedRequest | undefined} request @param {FingerprintText} memo
 * @returns {Promise<DocumentCardVisibility>} */
async function authoredTextVisibility(input, definiteOnly, request, memo) {
  try {
    const { card: { title, body, scope } } = input;
    if ((title !== null && typeof title !== "string") || typeof body !== "string") return hidden("uncertain");
    let legacy, plan, fingerprintKey;
    if (request) {
      const { plans } = request;
      if (!plans) return hidden("uncertain");
      legacy = plans.legacy;
      if (legacy) await validateFingerprintSigningKey(legacy.key.signingKey);
      plan = definiteOnly ? plans.definite : plans.normal;
    } else {
      const { textFacts, fingerprintKey: key, legacyFingerprint } = input;
      fingerprintKey = key;
      const evidence = await readTextFacts({ textFacts, legacyFingerprint }, scope);
      if (!evidence) return hidden("uncertain");
      legacy = evidence.legacy;
      const split = splitTextFacts(evidence.facts, legacy, definiteOnly);
      plan = textMatchPlan(split, false, split?.legacyFacts.length ? input.containmentThreshold : undefined);
    }
    if (plan === undefined) return hidden("uncertain");
    if (plan === null) return hidden("text_withheld");
    const texts = title === null ? [body] : [title, body];
    let { uncertain } = plan;
    if (legacy && plan.legacy) {
      const passages = await Promise.all(texts.map(text => memo(text, fingerprintKey, legacy)));
      const match = plan.legacy(passages.flat());
      if (match === true || (!definiteOnly && match === "ineligible")) return hidden("text_withheld");
      if (match === "ineligible") uncertain = true;
    }
    if (plan.core) {
      if (request?.plans) fingerprintKey = request.plans.key;
      const passages = await Promise.all(texts.map(text => memo(text, fingerprintKey)));
      const match = plan.core(passages.flat());
      if (match === true || (!definiteOnly && match === "ineligible")) return hidden("text_withheld");
      if (match === "ineligible") uncertain = true;
    }
    if (uncertain) return hidden("uncertain");
    return shown();
  } catch {
    return hidden("uncertain");
  }
}

/**
 * @template {{ ref: ItemRef }} T
 * @param {readonly T[]} rows
 * @param {LoadDocumentCardVisibility} loadInput
 * @param {boolean} [singleScopeSnapshot] The inputs share one scope and immutable request facts.
 */
export async function visibleDocumentCardRows(rows, loadInput, singleScopeSnapshot = false) {
  /** @type {T[]} */
  const visible = [];
  /** @type {Partial<Record<DocumentCardRowDropReason, number>>} */
  const drops = {};
  /** @param {DocumentCardRowDropReason} reason */
  const drop = (reason) => { drops[reason] = (drops[reason] ?? 0) + 1; };
  /** @type {ReturnType<typeof documentCardVisible.forRequest> | undefined} */
  let check;

  for (const row of rows) {
    const { ref } = row;
    if (ref?.type !== "card") {
      drop("invalid_ref");
      continue;
    }
    let input;
    try {
      input = await loadInput(ref);
    } catch {
      drop("load_failed");
      continue;
    }
    if (input === null) {
      drop("missing_input");
      continue;
    }
    if (singleScopeSnapshot) check ??= documentCardVisible.forRequest(input);
    const verdict = await (check ?? documentCardVisible)(input);
    if (!verdict.visible) drop(verdict.reason);
    else if (input.card.id !== ref.id) drop("id_mismatch");
    else if (input.card.scope.namespace !== ref.namespace) drop("scope_mismatch");
    else visible.push(row);
  }
  return { rows: visible, drops };
}

/** @param {DocumentCardStalenessInput} input */
export function documentCardStaleness(input) {
  try {
    const { card, memoryStates } = input;
    if (typeof memoryStates?.get !== "function" || !Array.isArray(card?.stale) || !Array.isArray(card.sourceMemories)) {
      return true;
    }
    if (card.stale.length > 0) return true;
    for (const source of card.sourceMemories) {
      if (!nonempty(source?.id) || !natural(source.revision)) return true;
      const state = memoryStates.get(source.id);
      if (state?.status !== "visible" || state.revision !== source.revision) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** @param {StaleReplacementInput} input @returns {StaleReplacement | null} */
export function resolveStaleReplacement(input) {
  try {
    const { replacementMemoryId, memoryStates, successorOf } = input;
    if (!memoryStates || !successorOf) return null;
    let memoryId = replacementMemoryId ?? undefined;
    const visited = new Set();
    while (nonempty(memoryId) && !visited.has(memoryId)) {
      visited.add(memoryId);
      const state = memoryStates.get(memoryId);
      if (state?.status === "historical" && natural(state.revision)) {
        memoryId = successorOf.get(memoryId);
        continue;
      }
      if (state?.status !== "visible" || successorOf.has(memoryId)) return null;
      const { revision, content, date } = state;
      return natural(revision) && nonempty(content) &&
        (date === null || (typeof date === "number" && Number.isSafeInteger(date)))
        ? { memoryId, revision, content, date }
        : null;
    }
  } catch {
    return null;
  }
  return null;
}

/** @param {DocumentCardSourceWithheldInput} input */
export function documentCardSourceWithheld(input) {
  try {
    const { rawRows, sourceLengthUtf16, facts, sourceExcluded, policy } = input;
    if (sourceExcluded !== false || !natural(sourceLengthUtf16) || sourceLengthUtf16 === 0 ||
        !Array.isArray(rawRows) || !rawRows.length || !Array.isArray(facts)) return true;
    const source = rawRows[0];
    let coveredUntil = 0;
    for (const row of rawRows) {
      if (row?.type !== "raw" || !validScope(row.scope) || !nonempty(row.messageKey) ||
          !nonempty(row.sessionKeyHash) || !/^[0-9a-f]{64}$/u.test(row.sessionKeyHash) ||
          row.startUtf16 !== coveredUntil || !natural(row.endUtf16) ||
          row.endUtf16 <= coveredUntil || row.endUtf16 > sourceLengthUtf16) return true;
      if (row.scope.owner !== source.scope.owner || row.scope.namespace !== source.scope.namespace ||
          row.sessionKeyHash !== source.sessionKeyHash || row.messageKey !== source.messageKey) return true;
      for (const fact of facts) {
        if (factHidesRow(fact, row, policy) !== false) return true;
      }
      coveredUntil = row.endUtf16;
    }
    return coveredUntil !== sourceLengthUtf16;
  } catch {
    return true;
  }
}
