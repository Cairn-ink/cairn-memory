import { CONTAINMENT_THRESHOLD } from "../decisions.mjs";
import { CoreError } from "../errors.mjs";
import { validateSuppressionFact } from "../suppression-fact.mjs";
import { coreFingerprintLabels, fingerprintMemoryPassages, fingerprintUnkeyedMemoryPassages, signShingleGrams } from "./fingerprint.mjs";
import { legacyPassageMatcher } from "./legacy-passages.mjs";
import { anchorPlanBinding, hasMaskEvidence, interiorMaskGrams, maskedAnchorFloor, rawAnchorGrams,
  rememberAnchorPlan } from "./mask-evidence.mjs";
import { maskResultsFor, ReadSpellings, rememberMaskSpellings } from "./mask-spelling-memo.mjs";
import { PRIVACY_REDACTION_VERSIONS } from "./redact.mjs";
import { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts, prepareCoreText } from "./text.mjs";
// Keep the owner marker available to adapter visibility readers independently of their judges.
export { deliveryMaskFacts } from "./mask-evidence.mjs";

/** @import { Scope } from "../ports/common.d.ts" */
/** @import { RetainedDigester } from "../ports/privacy.d.ts" */
/** @import { Tx } from "../ports/unit-of-work.d.ts" */
/** @import { FingerprintKey } from "./fingerprint.mjs" */
/** @import { MaskedAnchorPlan, MaskedReadFact } from "./mask-evidence.mjs" */
/** @import { SuppressionFact } from "../suppression-fact.mjs" */
/** @typedef {import("../suppression-fact.mjs").TextDigest} TextDigest */
/** @typedef {import("../suppression-fact.mjs").TextFact} TextFact */
/** @typedef {import("../ports/privacy.d.ts").PassageFingerprint} PassageFingerprint */

function invalidSnapshot() {
  throw new TypeError("Invalid withholding input");
}

/** @param {unknown} value */
function string(value) {
  if (typeof value !== "string") invalidSnapshot();
  return value;
}

/** @param {unknown} value */
function finiteNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) invalidSnapshot();
  return value;
}

/** @param {unknown} value */
const optionalString = (value) => value == null ? value : string(value);

/** @param {unknown} value */
function record(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalidSnapshot();
  return value;
}

export function snapshotReader() {
  // Share captured properties even when a record appears in multiple input slots.
  /** @type {WeakMap<object, Map<PropertyKey, PropertyDescriptor | undefined>>} */
  const captured = new WeakMap();

  /** @param {object} input @param {PropertyKey} name */
  function dataProperty(input, name) {
    let properties = captured.get(input);
    if (!properties) {
      properties = new Map();
      captured.set(input, properties);
    }
    if (!properties.has(name)) {
      // Capture the data value in one descriptor read, including for proxies.
      const property = Object.getOwnPropertyDescriptor(input, name);
      if (property && !Object.hasOwn(property, "value")) invalidSnapshot();
      properties.set(name, property);
    }
    return properties.get(name);
  }

  /** @param {object} input @param {PropertyKey} name @returns {unknown} */
  const field = (input, name) => dataProperty(input, name)?.value;

  /**
   * @template T
   * @param {unknown} input
   * @param {(value: unknown) => T} copy
   * @param {boolean} [allowHoles]
   */
  function array(input, copy, allowHoles = false) {
    if (!Array.isArray(input)) invalidSnapshot();
    const length = finiteNumber(field(input, "length"));
    if (!Number.isInteger(length) || length < 0 || length > 0xffff_ffff) invalidSnapshot();
    const values = [];
    for (let index = 0; index < length; index++) {
      const property = dataProperty(input, index);
      if (!property && !allowHoles) return undefined;
      values.push(copy(property?.value));
    }
    return Object.freeze(values);
  }

  /**
   * @template T
   * @param {unknown} input
   * @param {(value: unknown) => T} copy
   */
  const list = (input, copy) => array(input, copy) ?? invalidSnapshot();

  /** @param {unknown} input */
  function digest(input) {
    const data = record(input);
    return Object.freeze({
      alg: string(field(data, "alg")),
      value: string(field(data, "value")),
      pipeline: string(field(data, "pipeline")),
      redactionVersion: finiteNumber(field(data, "redactionVersion")),
      keyId: optionalString(field(data, "keyId")),
      label: optionalString(field(data, "label")),
    });
  }

  /** @param {unknown} input */
  const digests = (input) => list(input, digest);

  /** @param {unknown} input */
  function fingerprint(input) {
    const data = record(input);
    const shingles = field(data, "shingles");
    const retainedShingles = field(data, "retainedShingles");
    return Object.freeze({
      digests: digests(field(data, "digests")),
      // Sparse shingle evidence matters only for full-mode comparisons.
      shingles: shingles == null ? shingles : array(shingles, string) ?? false,
      keyId: optionalString(field(data, "keyId")),
      retainedShingles: retainedShingles === undefined ? undefined : list(retainedShingles, evidence => {
        const entry = record(evidence);
        return Object.freeze({ keyId: string(field(entry, "keyId")), shingles: list(field(entry, "shingles"), string) });
      }),
    });
  }

  /** @param {unknown} input */
  function source(input) {
    const data = record(input);
    return Object.freeze({
      id: string(field(data, "id")),
      createdAtMs: finiteNumber(field(data, "createdAtMs")),
    });
  }

  /** @param {unknown} input */
  function fact(input) {
    const data = record(input);
    const text = record(field(data, "text"));
    const mode = string(field(data, "mode"));
    let textSnapshot;
    if (mode === "exact") {
      textSnapshot = fingerprint(text);
    } else {
      const embedding = field(text, "embedding");
      textSnapshot = {
        ...fingerprint(text),
        embedding: embedding == null ? embedding : list(embedding, (item) => item),
      };
    }
    const sourceMemory = field(data, "sourceMemory");
    const maskedSpans = field(text, "maskedSpans");
    const bracketGrams = field(text, "bracketGrams");
    const exactAnchors = field(text, "exactAnchors");
    return Object.freeze({
      kind: string(field(data, "kind")),
      origin: string(field(data, "origin")),
      mode,
      text: Object.freeze({
        ...textSnapshot,
        ...(maskedSpans !== undefined && { maskedSpans }),
        ...(bracketGrams !== undefined && { bracketGrams }),
        ...(exactAnchors !== undefined && { exactAnchors }),
      }),
      sourceMemory: sourceMemory == null ? sourceMemory : source(sourceMemory),
    });
  }

  /** @param {unknown} input */
  const keyId = (input) => input == null ? null : string(field(record(input), "id"));

  return { dataProperty, field, array, list, digests, fingerprint, source, fact, keyId };
}

/** @typedef {ReturnType<ReturnType<typeof snapshotReader>["digests"]>[number]} DigestSnapshot */
/** @typedef {ReturnType<ReturnType<typeof snapshotReader>["fingerprint"]>} FingerprintSnapshot */
/** @typedef {ReturnType<ReturnType<typeof snapshotReader>["fact"]>} FactSnapshot */

/** @param {unknown} value */
const isHex = (value) => typeof value === "string" && /^[0-9a-f]+$/u.test(value);

/** @param {unknown} value */
const isKeyId = (value) => typeof value === "string" && value.length > 0;

/** @param {unknown} shingles @returns {Set<string> | null} */
function shingleSet(shingles) {
  return Array.isArray(shingles) && shingles.every(isHex) ? new Set(shingles) : null;
}

/** @typedef {{ reference: Set<string> | null; candidate: (shingles: unknown) => Set<string> | null }} PreparedShingles */

/** @param {readonly DigestSnapshot[]} digests */
function hasValidDigests(digests) {
  if (digests.length === 0) return false;
  for (const digest of digests) {
    // Validate each record with the same digest rules used when storing a fact.
    try {
      validateSuppressionFact({
        owner: "validation", actionId: "validation", kind: "text", origin: "forget", mode: "exact",
        text: { digests: [digest] },
      });
    } catch {
      return false;
    }
  }
  return true;
}

/** @param {{ digests?: readonly DigestSnapshot[] } | null | undefined} passage */
export function isValidFingerprint(passage) {
  return Array.isArray(passage?.digests) && hasValidDigests(passage.digests);
}

/** @param {{ id: string, createdAtMs: number }} source */
const isValidSource = (source) => source.id.length > 0 && Number.isSafeInteger(source.createdAtMs);

/** @param {FactSnapshot} fact */
function isValidFact(fact) {
  if (fact.kind !== "text") return false;
  try {
    // Exact facts keep the fingerprint shape checks and validate only digest content.
    const text = fact.mode === "exact" ? { digests: fact.text.digests } : fact.text;
    validateSuppressionFact({ owner: "validation", actionId: "validation", ...fact, text });
    return true;
  } catch {
    return false;
  }
}

/** @param {unknown} threshold @returns {threshold is number} */
export const isValidThreshold = (threshold) => typeof threshold === "number" && threshold > 0 && threshold <= 1;

/** @param {DigestSnapshot} left @param {DigestSnapshot} right */
function sameDigestDomain(left, right) {
  if (left.alg !== right.alg || left.keyId !== right.keyId) return false;
  if (left.label === undefined && right.label === undefined) {
    return left.keyId === null || left.pipeline === right.pipeline;
  }
  return left.pipeline === right.pipeline && left.redactionVersion === right.redactionVersion &&
    (left.label ?? left.pipeline) === (right.label ?? right.pipeline);
}

/** @param {readonly DigestSnapshot[]} a @param {readonly DigestSnapshot[]} b */
function hasExactDigestMatch(a, b) {
  // Keep the historical alias API for unlabelled inputs.
  return b.some(right => a.some(left => left.value === right.value &&
    (left.label === undefined && right.label === undefined ? left.alg === right.alg : sameDigestDomain(left, right))));
}

/** @param {readonly TextDigest[]} a @param {readonly TextDigest[]} b */
export function exactDigestMatch(a, b) {
  try {
    const snapshot = snapshotReader();
    const left = snapshot.digests(a);
    const right = snapshot.digests(b);
    return !hasValidDigests(left) || !hasValidDigests(right) || hasExactDigestMatch(left, right);
  } catch {
    return true;
  }
}

/** @param {readonly DigestSnapshot[]} a @param {readonly DigestSnapshot[]} b */
export function compareValidatedDigests(a, b) {
  let comparable = false;
  for (const right of b) {
    for (const left of a) {
      if (!sameDigestDomain(left, right)) continue;
      if (left.value === right.value) return true;
      comparable = true;
    }
  }
  return comparable ? false : "ineligible";
}

/** @param {Partial<FingerprintSnapshot>} fingerprint */
function hasNoKeyOrShingles({ keyId, shingles, retainedShingles, digests }) {
  return keyId == null && shingles == null &&
    (retainedShingles === undefined || (Array.isArray(retainedShingles) && retainedShingles.length === 0)) &&
    !digests?.some(digest => digest.alg === "hmac" || digest.keyId != null);
}

/**
 * @param {Partial<FingerprintSnapshot>} passage
 * @param {Partial<FingerprintSnapshot>} reference
 * @param {number} threshold
 * @param {boolean} checkContainment
 * @param {boolean} [containmentKeyUnavailable]
 */
export function shingleContainmentMatch(passage, reference, threshold, checkContainment, containmentKeyUnavailable = false) {
  return compareShingles(passage, reference, threshold, checkContainment, containmentKeyUnavailable);
}

/**
 * @param {Partial<FingerprintSnapshot>} passage
 * @param {Partial<FingerprintSnapshot>} reference
 * @param {number} threshold
 * @param {boolean} checkContainment
 * @param {boolean} containmentKeyUnavailable
 * @param {PreparedShingles} [prepared]
 */
function compareShingles(passage, reference, threshold, checkContainment, containmentKeyUnavailable, prepared) {
  if (reference.shingles == null && passage.digests?.some(left => left.label !== undefined &&
    reference.digests?.some(right => sameDigestDomain(left, right)))) return false;
  // A comparable digest miss settles containment only when neither side has key evidence.
  if (hasNoKeyOrShingles(passage) && hasNoKeyOrShingles(reference)) return false;

  const retained = Array.isArray(passage.retainedShingles) &&
    reference.digests?.some(digest => digest.alg === "hmac" && digest.keyId === reference.keyId &&
      digest.pipeline === "core" && (digest.label ?? digest.pipeline) === "core") &&
    passage.retainedShingles.find(evidence => evidence.keyId === reference.keyId);
  const candidate = retained || passage;
  if (!Array.isArray(candidate.shingles) || !Array.isArray(reference.shingles)) return "ineligible";
  const candidateSet = prepared?.candidate(candidate.shingles);
  const referenceSet = prepared?.reference;
  if (prepared ? !candidateSet || !referenceSet :
    !candidate.shingles.every(isHex) || !reference.shingles.every(isHex)) return "ineligible";
  if (!isKeyId(candidate.keyId) || !isKeyId(reference.keyId)) return "ineligible";
  if (!checkContainment) return false;
  if ((!retained && containmentKeyUnavailable) || reference.keyId !== candidate.keyId) return "ineligible";
  if (candidate.shingles.length === 0 || reference.shingles.length === 0) return false;

  const shingles = candidateSet ?? new Set(candidate.shingles);
  let shared = 0;
  if (referenceSet && referenceSet.size === reference.shingles.length && shingles.size < referenceSet.size) {
    for (const shingle of shingles) if (referenceSet.has(shingle)) shared++;
  } else {
    // Historical facts can repeat a shingle. Each occurrence counts toward containment.
    for (const shingle of reference.shingles) if (shingles.has(shingle)) shared++;
  }
  // Round toward withholding at the threshold.
  return shared > 0 && shared / reference.shingles.length >= threshold - 1e-12;
}

/**
 * @param {FingerprintSnapshot} passage
 * @param {FactSnapshot} fact
 * @param {number} threshold
 * @param {boolean} checkContainment
 * @param {boolean} [containmentKeyUnavailable]
 * @param {PreparedShingles} [prepared]
 */
function comparePassage(passage, fact, threshold, checkContainment, containmentKeyUnavailable = false, prepared) {
  const digest = compareValidatedDigests(passage.digests, fact.text.digests);
  if (digest !== false) return digest;
  if (fact.mode === "exact") return false;
  return compareShingles(passage, fact.text, threshold, checkContainment, containmentKeyUnavailable, prepared);
}

/**
 * @param {PassageFingerprint} passage
 * @param {TextFact} fact
 * @param {number} [threshold]
 */
export function withholdsPassage(passage, fact, threshold = CONTAINMENT_THRESHOLD) {
  return withholdsAnyPassage([passage], [fact], threshold);
}

/** @param {TextFact} fact */
export function requiresLegacyMacDomain({ text }) {
  // Legacy MAC labels are adapter-owned. With only keyed digests, core cannot prove a miss.
  return text.digests.every(digest => digest.keyId !== null) &&
    text.digests.some(digest => (digest.label ?? digest.pipeline) !== "core");
}

/**
 * @param {readonly PassageFingerprint[]} passages
 * @param {readonly TextFact[]} facts
 * @param {number} [threshold]
 */
export function withholdsAnyPassage(passages, facts, threshold = CONTAINMENT_THRESHOLD) {
  return passageWithholding(passages, facts, threshold) !== false;
}

/**
 * @param {readonly PassageFingerprint[]} passages
 * @param {readonly TextFact[]} facts
 * @param {number} [threshold]
 * @returns {boolean | "ineligible"}
 */
export function passageWithholding(passages, facts, threshold = CONTAINMENT_THRESHOLD) {
  try {
    const snapshot = snapshotReader();
    const candidates = snapshot.list(passages, snapshot.fingerprint);
    const stored = snapshot.list(facts, snapshot.fact);
    const cutoff = finiteNumber(threshold);
    if (!candidates.every(isValidFingerprint) || !stored.every(isValidFact) || !isValidThreshold(cutoff)) return "ineligible";
    let result = /** @type {false | "ineligible"} */ (false);
    for (const passage of candidates) {
      for (const fact of stored) {
        const match = comparePassage(passage, fact, cutoff, true);
        if (match === true) return true;
        if (match === "ineligible") result = match;
      }
    }
    return result;
  } catch {
    return "ineligible";
  }
}

/**
 * Captures and validates the stored side once for repeated passage comparisons.
 * @param {readonly TextFact[]} facts
 * @param {number} [threshold]
 * @returns {(passages: readonly PassageFingerprint[]) => boolean | "ineligible"}
 */
export function preparePassageWithholding(facts, threshold = CONTAINMENT_THRESHOLD) {
  try {
    const snapshot = snapshotReader();
    const stored = snapshot.list(facts, snapshot.fact);
    if (!isValidThreshold(threshold) || !stored.every(isValidFact)) return () => "ineligible";
    const references = stored.map(fact => ({ fact, reference: shingleSet(fact.text.shingles) }));
    return passages => {
      try {
        const snapshot = snapshotReader();
        const candidates = snapshot.list(passages, snapshot.fingerprint);
        if (!candidates.every(isValidFingerprint)) return "ineligible";
        /** @type {Map<unknown, Set<string> | null>} */
        const sets = new Map();
        /** @param {unknown} shingles */
        const candidate = shingles => {
          if (!sets.has(shingles)) sets.set(shingles, shingleSet(shingles));
          return sets.get(shingles) ?? null;
        };
        let result = /** @type {false | "ineligible"} */ (false);
        for (const passage of candidates) {
          for (const { fact, reference } of references) {
            const match = comparePassage(passage, fact, threshold, true, false, { reference, candidate });
            if (match === true) return true;
            if (match === "ineligible") result = match;
          }
        }
        return result;
      } catch {
        return "ineligible";
      }
    };
  } catch {
    return () => "ineligible";
  }
}

/**
 * @param {readonly PassageFingerprint[]} passages
 * @param {readonly TextFact[]} facts
 * @param {{ id: string } | null} key
 * @param {number} [threshold]
 * @param {{ id: string, createdAtMs: number }} [edit]
 */
export function blocksMemoryPassage(passages, facts, key, threshold = CONTAINMENT_THRESHOLD, edit) {
  return blocksPassages(passages, facts, key, threshold, edit, false);
}

/** @typedef {{ keyId: string | null, trustedFacts: WeakSet<SuppressionFact> }} SaveVisibilityContext */
/** @typedef {{ current?: SaveVisibilityContext | undefined }} SaveVisibilitySlot */
// A host can load the service and the adapter from separate copies of Core.
const saveVisibility = "__cairnSaveVisibility";

/** @template {Tx} T @param {T} tx @returns {T} */
export function attachSaveVisibility(tx) {
  return Object.defineProperty(tx, saveVisibility, { value: {} });
}

/** @param {Tx} tx @returns {SaveVisibilitySlot | undefined} */
function saveVisibilitySlot(tx) {
  return Object.getOwnPropertyDescriptor(tx, saveVisibility)?.value;
}

/** @param {Tx} tx */
export function saveVisibilityContext(tx) {
  return saveVisibilitySlot(tx)?.current;
}

/** @template T @param {{ id: string } | null} key @param {(tx: Tx) => Promise<T>} body */
export function withSaveVisibility(key, body) {
  return async (/** @type {Tx} */ tx) => {
    const slot = saveVisibilitySlot(tx);
    if (!slot) return body(tx);
    const previous = slot.current;
    slot.current = { keyId: key?.id ?? null, trustedFacts: new WeakSet() };
    try {
      return await body(tx);
    } finally {
      slot.current = previous;
    }
  };
}

/**
 * Adapter-decoded facts registered on this transaction are validated and immutable.
 * @param {Tx} tx @param {readonly PassageFingerprint[]} passages
 * @param {readonly TextFact[]} facts @param {{ id: string } | null} key
 * @param {TextFact["sourceMemory"]} [edit]
 */
export function blocksSavePassages(tx, passages, facts, key, edit) {
  const trusted = saveVisibilityContext(tx)?.trustedFacts;
  return blocksPassages(passages, facts, key, CONTAINMENT_THRESHOLD, edit ?? undefined,
    trusted !== undefined && facts.every(fact => trusted.has(fact)));
}

/**
 * @param {readonly PassageFingerprint[]} passages @param {readonly TextFact[]} facts
 * @param {{ id: string } | null} key @param {number} threshold
 * @param {{ id: string, createdAtMs: number } | undefined} edit @param {boolean} trustedFacts
 */
function blocksPassages(passages, facts, key, threshold, edit, trustedFacts) {
  try {
    const snapshot = snapshotReader();
    const candidates = snapshot.list(passages, snapshot.fingerprint);
    const stored = trustedFacts ? facts : snapshot.list(facts, snapshot.fact);
    const activeKeyId = snapshot.keyId(key);
    const cutoff = finiteNumber(threshold);
    const edited = edit === undefined ? undefined : snapshot.source(edit);
    if (!candidates.every(isValidFingerprint) || (!trustedFacts && !stored.every(isValidFact)) || !isValidThreshold(cutoff) ||
        (activeKeyId !== null && !isKeyId(activeKeyId)) || (edited && !isValidSource(edited))) return true;

    return stored.some((fact) => {
      const source = fact.sourceMemory;
      const checkContainment = fact.mode === "full" && (fact.origin === "edit"
        ? !edited || !source || source.id !== edited.id || source.createdAtMs !== edited.createdAtMs
        // Stricter than hosted after a key change: see checksExplicitPassages.
        : candidates.length > 1 || candidates.some((passage) => passage.keyId !== fact.text.keyId));
      const containmentKeyUnavailable = checkContainment && (activeKeyId === null || fact.text.keyId !== activeKeyId);
      if (containmentKeyUnavailable && candidates.length === 0) return true;
      // The exemption skips containment only after a comparable exact miss.
      return candidates.some((passage) =>
        comparePassage(passage, fact, cutoff, checkContainment, containmentKeyUnavailable) !== false);
    });
  } catch {
    return true;
  }
}

/** @param {Scope} scope @param {readonly TextFact[]} facts */
function legacyMatcher(scope, facts) {
  if (facts.some(fact => fact?.owner !== scope.owner || (fact.namespace ?? null) !== scope.namespace)) {
    throw new CoreError("internal_error");
  }
  return legacyPassageMatcher(scope, facts);
}

// Only cache keyless evidence, never a withholding decision. The private handle
// cannot supply a digest for any other sentence or for a keyed transaction.
/** @type {WeakMap<object, Map<string, PassageFingerprint[]>>} */
const cardEvidence = new WeakMap();

/** @param {readonly string[]} texts */
export async function prepareCardEvidence(texts) {
  const token = {};
  const evidence = new Map();
  for (const text of new Set(texts)) {
    evidence.set(text, await fingerprintMemoryPassages(text, prepareCoreText(text), null));
  }
  cardEvidence.set(token, evidence);
  return token;
}

/** @param {Scope} scope @param {readonly TextFact[]} textFacts
 * @param {() => Promise<{ fingerprintKey: FingerprintKey | null, digesters?: readonly RetainedDigester[], generated?: boolean }>} loadKeys
 * @param {boolean} allOrigins
 * @param {object} [prepared]
 */
export async function createTextWithholding(scope, textFacts, loadKeys, allOrigins, prepared) {
  const legacyWithholds = legacyMatcher(scope, textFacts);
  const facts = allOrigins ? textFacts : textFacts.filter(({ origin }) => origin === "forget");
  const { fingerprintKey, digesters, generated } = facts.length ? await loadKeys() : { fingerprintKey: null };
  // Mask variants alone omit a plain generated spelling. Reuse its fingerprints.
  const masked = generated ? await prepareMaskedPassageWithholding(facts, fingerprintKey, digesters) : undefined;
  return async (/** @type {readonly string[]} */ texts, legacyTexts = texts) => {
    if (legacyWithholds && legacyTexts.some(legacyWithholds)) return true;
    if (!facts.length) return false;
    const cache = prepared && !fingerprintKey && !digesters?.length ? cardEvidence.get(prepared) : undefined;
    const passages = await Promise.all([...new Set(texts)].map(text =>
      cache?.get(text) ?? fingerprintMemoryPassages(text, prepareCoreText(text), fingerprintKey, undefined, digesters)));
    const fingerprints = passages.flat();
    return withholdsAnyPassage(fingerprints, facts) || (masked !== undefined && masked(fingerprints) !== false);
  };
}

/**
 * Compute the marker MACs separately from ordinary withholding. A retained
 * shingle domain signs the same grams through the adapter's signer.
 * @param {readonly TextFact[]} facts
 * @param {FingerprintKey | null} key
 * @param {readonly RetainedDigester[]} [digesters]
 */
async function maskedInteriorMacs(facts, key, digesters) {
  const keys = new Set(facts.filter(fact => fact.mode === "full" && fact.text.shingles?.length)
    .map(fact => fact.text.keyId));
  /** @type {Map<string, Set<string>>} */
  const result = new Map();
  for (const keyId of keys) {
    if (!keyId) continue;
    const retained = digesters?.find(digester => digester.keyId === keyId && digester.alg === "hmac" && digester.label === "core");
    if (retained) {
      try {
        const macs = await Promise.all([...interiorMaskGrams].map(gram => retained.mac(gram)));
        if (macs.every(mac => typeof mac === "string" && /^[0-9a-f]{64}$/u.test(mac))) result.set(keyId, new Set(macs));
      } catch {
        // Leave the domain absent so maskedPassageComparison reports ineligible.
      }
    } else if (key?.id === keyId) {
      result.set(keyId, new Set(await signShingleGrams(interiorMaskGrams, key, coreFingerprintLabels)));
    }
  }
  return result;
}

/** @param {Map<string, Set<string>>} interior @param {string | null | undefined} keyId
 * @param {string[] | null | undefined} shingles */
function withoutMaskInteriors(interior, keyId, shingles) {
  const ignored = keyId == null ? undefined : interior.get(keyId);
  return ignored && Array.isArray(shingles) ? shingles.filter(shingle => !ignored.has(shingle)) : shingles;
}

/** @param {readonly TextFact[]} facts @param {Map<string, Set<string>>} interior */
function maskedPassageComparison(facts, interior) {
  // Preserve definite hits (including keyless digests). Without a required
  // marker set, counting all reference grams cannot prove a miss.
  const incomplete = facts.some(({ mode, text }) => mode === "full" && text.shingles?.length &&
    (!text.keyId || !interior.has(text.keyId)));
  const comparable = facts.map(fact => {
    const { exactAnchors: _exactAnchors, ...text } = fact.text;
    return { ...fact, text: { ...text, shingles: withoutMaskInteriors(interior, text.keyId, text.shingles) } };
  });
  const compare = preparePassageWithholding(comparable);
  const masked = (/** @type {readonly PassageFingerprint[]} */ passages) => {
    const match = compare(passages.map(passage => ({
      ...passage,
      shingles: withoutMaskInteriors(interior, passage.keyId, passage.shingles) ?? null,
      retainedShingles: passage.retainedShingles?.map(({ keyId, shingles }) => ({
        keyId, shingles: withoutMaskInteriors(interior, keyId, [...shingles]) ?? [],
      })),
    })));
    return incomplete && match === false ? /** @type {const} */ ("ineligible") : match;
  };
  return { masked, exactOnly: comparable.every(fact => fact.mode === "exact") };
}

/**
 * @param {readonly TextFact[]} facts
 * @param {FingerprintKey | null} key
 * @param {readonly RetainedDigester[]} [digesters]
 */
export async function prepareMaskedPassageWithholding(facts, key, digesters) {
  const marked = facts.filter(hasMaskEvidence);
  if (marked.length === 0) return () => /** @type {const} */ (false);
  return maskedPassageComparison(marked, await maskedInteriorMacs(marked, key, digesters)).masked;
}

/** @param {TextFact} fact @param {string} keyId @param {ReadonlySet<string>} interior */
function prefilterEvidence(fact, keyId, interior) {
  const { bracketGrams, exactAnchors, shingles, digests } = fact.text;
  if (fact.mode !== "full" || fact.text.keyId !== keyId || !shingles?.length ||
      !Number.isSafeInteger(bracketGrams) || bracketGrams === undefined || bracketGrams < 0 ||
      !Number.isSafeInteger(exactAnchors) || exactAnchors === undefined || exactAnchors <= 0) return;
  const unique = shingleSet(shingles);
  if (!unique || unique.size !== shingles.length || [...interior].some(mac => !unique.has(mac))) return;
  // Every variant has a core MAC and an unlabelled SHA. Skip only when an
  // exact miss would be comparable and the current shingle lane is eligible.
  if (!digests.some(digest => (digest.alg === "sha256" && digest.keyId === null && digest.label === undefined) ||
    (digest.alg === "hmac" && digest.keyId === keyId && digest.pipeline === "core" &&
      (digest.label === undefined || (digest.label === "core" && digest.redactionVersion === PRIVACY_REDACTION_VERSIONS.core))))) return;
  try {
    validateSuppressionFact(fact);
  } catch {
    return;
  }
  const anchors = shingles.filter(shingle => !interior.has(shingle));
  const floor = maskedAnchorFloor(anchors.length, bracketGrams, exactAnchors);
  if (floor > 0) return { anchors, floor };
}

/** @import { MaskedReadOutcome } from "./withholds.mjs" */
/** @type {typeof import("./withholds.mjs").prepareMaskedTextRead} */
export async function prepareMaskedTextRead(scope, textFacts, loadKeys, options) {
  try {
    return await prepareMaskedTextComparison(scope, textFacts, loadKeys, options);
  } catch {
    return async () => ({ outcome: /** @type {const} */ ("unavailable"), plan: undefined });
  }
}

/** @type {typeof prepareMaskedTextRead} */
async function prepareMaskedTextComparison(scope, textFacts, loadKeys, { allOrigins = false, legacyPassages = true, shareSpellings = false, reuseMasks = false, maskRead } = {}) {
  /** @param {TextFact} fact */
  const eligible = fact => fact.kind === "text" && (allOrigins || fact.origin === "forget") && hasMaskEvidence(fact);
  const marked = textFacts.filter(eligible);
  if (marked.length === 0) return async () => ({ outcome: "clear", plan: undefined });
  const positions = textFacts.flatMap((fact, index) => eligible(fact) ? [index] : []);
  if (marked.some(fact => fact.owner !== scope.owner || (fact.namespace ?? null) !== scope.namespace)) {
    throw new CoreError("internal_error");
  }
  const { fingerprintKey: loadedKey, digesters } = await loadKeys();
  const fingerprintKey = loadedKey && { id: loadedKey.id, signingKey: loadedKey.signingKey };
  const interior = await maskedInteriorMacs(marked, fingerprintKey, digesters);
  const activeInteriors = fingerprintKey && interior.get(fingerprintKey.id);
  const filters = fingerprintKey && activeInteriors && !digesters?.length ?
    marked.map(fact => prefilterEvidence(fact, fingerprintKey.id, activeInteriors)) : [];
  const canFilter = fingerprintKey && filters.some(filter => filter !== undefined);
  const binding = canFilter ? bindPreparedFacts(scope, textFacts, marked, eligible) : undefined;

  /** @typedef {Map<string, { whole: Set<string>, variants: string[] | null }>} ComparisonSpellings */
  const workLimit = fingerprintKey ? undefined : KEYLESS_MASK_WORK_UNITS;
  const v1 = reuseMasks ? maskResultsFor(maskRead ?? {}) : undefined;
  const scopeKey = v1 ? JSON.stringify([scope.owner, scope.namespace]) : "";

  /** @param {ComparisonSpellings} spellings
   * @param {readonly string[]} texts @param {readonly string[]} legacyTexts
   * @param {ReadonlySet<string>} [boundInputs] @param {Set<number>} [skips]
   * @returns {Promise<MaskedReadOutcome>}
   */
  async function compareWithSpellings(spellings, texts, legacyTexts, boundInputs, skips) {
    let comparedFacts = marked;
    if (fingerprintKey && canFilter) {
      // Use the complete Raw spelling as the window for every run. This
      // also covers the whole-spelling legacy segmenter and its sub-runs.
      const allGrams = new Set();
      let safe = true;
      for (const raw of boundInputs ?? new Set([...texts, ...legacyTexts])) {
        const grams = rawAnchorGrams(raw);
        if (grams === null) {
          safe = false;
          break;
        }
        for (const gram of grams) allGrams.add(gram);
      }
      if (safe) {
        const allAnchors = new Set(await signShingleGrams(allGrams, fingerprintKey, coreFingerprintLabels));
        comparedFacts = marked.filter((_, index) => {
          const filter = filters[index];
          if (!filter || !belowAnchorFloor(filter, allAnchors)) return true;
          skips?.add(positions[index]);
          return false;
        });
      }
    }
    if (comparedFacts.length === 0) return "clear";

    const legacyMatch = legacyPassages ? legacyPassageMatcher(scope, comparedFacts, { failClosed: false }) : undefined;
    const { masked: comparePassages, exactOnly } = maskedPassageComparison(comparedFacts, interior);
    /** @param {string} text */
    function masked(text) {
      const cached = spellings.get(text);
      if (cached) return cached;
      /** @type {Set<string>} */
      const whole = v1 ? new ReadSpellings(v1, scopeKey) : new Set();
      const result = { whole, variants: maskedComparisonTexts(text, whole, workLimit) };
      spellings.set(text, result);
      return result;
    }
    /** @param {Iterable<string>} inputs */
    async function compareSpellings(inputs) {
      const passages = await Promise.all(Array.from(inputs, text =>
        fingerprintMemoryPassages(text, prepareCoreText(text), fingerprintKey, undefined, digesters,
          { requireRetainedEvidence: true, exactOnly })));
      return comparePassages(passages.flat());
    }
    if (legacyMatch) for (const text of legacyTexts) {
      const { variants } = masked(text);
      if (!variants) return "unavailable";
      if (variants.some(legacyMatch)) return "masked";
    }
    const inputs = texts.map(masked);
    if (inputs.some(({ variants }) => variants === null)) return "unavailable";
    const whole = new Set(inputs.flatMap(({ whole }) => [...whole]));
    // Whole-text masked spellings require a definite hit.
    if (whole.size && await compareSpellings(whole) === true) return "masked";
    const candidates = new Set(inputs.flatMap(({ variants }) => variants?.filter(text => !whole.has(text)) ?? []));
    const match = candidates.size ? await compareSpellings(candidates) : false;
    return match === true ? "masked" : match === false ? "clear" : "unavailable";
  }

  return async (texts, legacyTexts = texts, withPlan = true) => {
    try {
      const inputs = withPlan && binding !== undefined ? new Set([...texts, ...legacyTexts]) : undefined;
      const skips = inputs && new Set();
      /** @type {ComparisonSpellings} */
      const spellings = new Map();
      const compare = compareWithSpellings.bind(null, spellings);
      const outcome = await compare(texts, legacyTexts, inputs, skips);
      const plan = inputs && binding !== undefined && fingerprintKey && skips?.size && binding === anchorPlanBinding(scope, textFacts)
        ? rememberAnchorPlan(binding, fingerprintKey, inputs, skips) : undefined;
      const memo = shareSpellings && outcome === "clear" && spellings.size ?
        rememberMaskSpellings(spellings, workLimit) : undefined;
      return { outcome, plan, ...(memo && { memo }) };
    } catch {
      return { outcome: "unavailable", plan: undefined };
    }
  };
}

/** @type {typeof import("./withholds.mjs").readTimeMaskedTextWithholding} */
export async function readTimeMaskedTextWithholding(scope, textFacts, loadKeys, options) {
  const detailed = await prepareMaskedTextRead(scope, textFacts, loadKeys, options);
  /** @type {import("./withholds.mjs").MaskedTextWithholding} */
  const read = Object.assign(
    async (/** @type {readonly string[]} */ texts, legacyTexts = texts) =>
      (await detailed(texts, legacyTexts, false)).outcome !== "clear",
    { detailed, async withAnchorPlan(/** @type {readonly string[]} */ texts, legacyTexts = texts) {
      const { outcome, plan } = await detailed(texts, legacyTexts);
      return { withheld: outcome !== "clear", plan };
    } },
  );
  return read;
}

/** @param {Scope} scope @param {readonly MaskedReadFact[]} facts @param {readonly MaskedReadFact[]} prepared
 * @param {(fact: TextFact) => boolean} eligible
 */
function bindPreparedFacts(scope, facts, prepared, eligible) {
  // Key loading and signing the interiors can yield before filter preparation.
  // Bind a skip index only if it still names the same fact in the current list.
  const marked = facts.filter(eligible);
  if (marked.length === prepared.length && marked.every((fact, index) => fact === prepared[index])) {
    return anchorPlanBinding(scope, facts);
  }
}

/** @param {{ anchors: string[], floor: number }} filter @param {ReadonlySet<string>} macs */
function belowAnchorFloor({ anchors, floor }, macs) {
  let shared = 0;
  for (const anchor of anchors) {
    if (macs.has(anchor) && ++shared === floor) return false;
  }
  return true;
}

/** @type {typeof createTextWithholding} */
export const readTimeTextWithholding = async (scope, textFacts, loadKeys, allOrigins) => {
  /** @type {ReturnType<typeof loadKeys> | undefined} */
  let keys;
  const original = await createTextWithholding(scope, textFacts, () => keys ??= loadKeys(), allOrigins);
  const masked = await readTimeMaskedTextWithholding(scope, textFacts, () => keys ??= loadKeys(), { allOrigins });
  return async (texts, legacyTexts = texts) => await original(texts, legacyTexts) || await masked(texts, legacyTexts);
};

/** All-origin withholding for a keyless store whose operations are synchronous.
 * @param {Scope} scope @param {readonly TextFact[]} facts @param {(text: string) => string} hash
 */
export function createUnkeyedTextWithholding(scope, facts, hash) {
  const legacyWithholds = legacyMatcher(scope, facts);
  return (/** @type {readonly string[]} */ texts) => {
    if (legacyWithholds && texts.some(legacyWithholds)) return true;
    if (!facts.length) return false;
    const passages = [...new Set(texts)].flatMap(text => fingerprintUnkeyedMemoryPassages(text, prepareCoreText(text), hash));
    return withholdsAnyPassage(passages, facts);
  };
}
