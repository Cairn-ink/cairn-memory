import { CONTAINMENT_THRESHOLD } from "../decisions.mjs";
import { CoreError } from "../errors.mjs";
import { validateSuppressionFact } from "../suppression-fact.mjs";
import { fingerprintMemoryPassages, fingerprintUnkeyedMemoryPassages } from "./fingerprint.mjs";
import { legacyPassageMatcher } from "./legacy-passages.mjs";
import { prepareCoreText } from "./text.mjs";

/** @import { Scope } from "../ports/common.d.ts" */
/** @import { RetainedDigester } from "../ports/privacy.d.ts" */
/** @import { Tx } from "../ports/unit-of-work.d.ts" */
/** @import { FingerprintKey } from "./fingerprint.mjs" */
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
    return Object.freeze({
      kind: string(field(data, "kind")),
      origin: string(field(data, "origin")),
      mode,
      text: Object.freeze(textSnapshot),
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

/** @param {Scope} scope @param {readonly TextFact[]} textFacts
 * @param {() => Promise<{ fingerprintKey: FingerprintKey | null, digesters?: readonly RetainedDigester[] }>} loadKeys
 * @param {boolean} allOrigins
 */
export async function createTextWithholding(scope, textFacts, loadKeys, allOrigins) {
  const legacyWithholds = legacyMatcher(scope, textFacts);
  const facts = allOrigins ? textFacts : textFacts.filter(({ origin }) => origin === "forget");
  const { fingerprintKey, digesters } = facts.length ? await loadKeys() : { fingerprintKey: null };
  return async (/** @type {readonly string[]} */ texts, legacyTexts = texts) => {
    if (legacyWithholds && legacyTexts.some(legacyWithholds)) return true;
    if (!facts.length) return false;
    const passages = await Promise.all([...new Set(texts)].map(text =>
      fingerprintMemoryPassages(text, prepareCoreText(text), fingerprintKey, undefined, digesters)));
    return withholdsAnyPassage(passages.flat(), facts);
  };
}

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
