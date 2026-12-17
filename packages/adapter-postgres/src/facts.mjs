// Contract: every stored value (slot, slot hash, body, lookup columns, digest
// rows) is derived only from a snapshot that is itself validated. The snapshot is
// a fresh graph of plain objects and arrays built by one pass over the caller's
// fact; each field and array length comes from one property-descriptor lookup
// (never a get). An input object reached twice yields two independent copies,
// both validated, so what is stored is always exactly what was validated. The
// snapshot keeps no state between calls.
import { CoreError, compareUtf8, factBody, validateSuppressionFact } from "../../core/src/index.mjs";
import { copyPreimageByteLengths, textDigestTuple } from "../../core/src/suppression-fact.mjs";

/** @import { SuppressionFact, TextDigest } from "../../core/src/suppression-fact.mjs" */

const encoder = new TextEncoder();
const MAX_FLOAT4 = 3.4028234663852886e38;

/** @typedef {(value: unknown, trusted?: boolean) => unknown} SnapshotField */

/** @returns {never} */
function invalidInput() {
  throw new CoreError("invalid_input");
}

/** @type {SnapshotField} */
function copyString(value) {
  if (typeof value !== "string") invalidInput();
  return value;
}

/** @type {SnapshotField} */
function copyNumber(value) {
  if (typeof value !== "number") invalidInput();
  return value;
}

/** @param {SnapshotField} copy @returns {SnapshotField} */
function optional(copy) {
  return (value, trusted) => value === undefined ? undefined : copy(value, trusted);
}

/** @param {SnapshotField} copy @returns {SnapshotField} */
function nullable(copy) {
  return (value, trusted) => value === null ? null : copy(value, trusted);
}

/** @param {unknown} value @returns {asserts value is object} */
function assertPlainObject(value) {
  if (value === null || typeof value !== "object") invalidInput();
  const prototype = Object.getPrototypeOf(value);
  if (Array.isArray(value) || (prototype !== null && prototype !== Object.prototype)) invalidInput();
}

/** @param {object} value @param {string} key @returns {unknown} */
function readField(value, key) {
  const field = Object.getOwnPropertyDescriptor(value, key);
  if (!field?.enumerable || !Object.hasOwn(field, "value")) invalidInput();
  // One reflective read per field: the descriptor's value is the value we keep.
  return field.value;
}

/**
 * @param {object} value
 * @param {Record<string, SnapshotField>} fields
 * @param {Record<string, unknown> | undefined} snapshot
 */
function copyFields(value, fields, snapshot) {
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => !Object.hasOwn(fields, key))) invalidInput();
  for (const key of keys) {
    if (typeof key === "string") {
      if (snapshot === undefined) fields[key](readField(value, key), true);
      else if (!Object.hasOwn(snapshot, key)) snapshot[key] = fields[key](readField(value, key));
    }
  }
  return snapshot;
}

/** @param {unknown} value @param {Record<string, SnapshotField>} fields @param {boolean} [trusted] */
function copyObject(value, fields, trusted) {
  assertPlainObject(value);
  return copyFields(value, fields, trusted ? undefined : Object.create(null));
}

/** @param {SnapshotField} copy @returns {SnapshotField} */
function arrayOf(copy) {
  return (value, trusted) => {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalidInput();
    // Driver JSON arrays are dense data properties. Validate their elements in place.
    if (trusted) {
      for (const item of value) copy(item, true);
      return value;
    }
    const lengthField = Object.getOwnPropertyDescriptor(value, "length");
    if (!lengthField || !Object.hasOwn(lengthField, "value")) invalidInput();
    const length = lengthField.value;
    const keys = new Set(Reflect.ownKeys(value));
    if (!Number.isSafeInteger(length) || length < 0 || keys.size !== length + 1) invalidInput();
    const snapshot = [];
    for (let i = 0; i < length; i++) {
      const key = String(i);
      if (!keys.has(key)) invalidInput();
      const element = Object.getOwnPropertyDescriptor(value, key);
      if (!element || !Object.hasOwn(element, "value")) invalidInput();
      snapshot.push(copy(element.value));
    }
    return snapshot;
  };
}

const digestFields = {
  alg: copyString,
  value: copyString,
  pipeline: copyString,
  redactionVersion: copyNumber,
  keyId: nullable(copyString),
  label: optional(copyString),
};
const textFields = {
  digests: arrayOf((value, trusted) => copyObject(value, digestFields, trusted)),
  sentenceMacs: (/** @type {unknown} */ value, /** @type {boolean | undefined} */ trusted) => copyObject(value, {
    version: copyNumber, keyId: copyString, whole: copyString, values: arrayOf(copyString), proof: copyString,
  }, trusted),
  preimageByteLengths: copyPreimageByteLengths,
  maskedSpans: optional(copyNumber),
  bracketGrams: optional(copyNumber),
  exactAnchors: optional(copyNumber),
  shingles: optional(nullable(arrayOf(copyString))),
  embedding: optional(nullable(arrayOf(copyNumber))),
  keyId: optional(nullable(copyString)),
};
const sourceMemoryFields = { id: copyString, createdAtMs: copyNumber };
const sessionFields = {
  client: copyString,
  // Core requires exactly one of these own fields.
  sessionId: copyString,
  sessionKeyHash: copyString,
};
const windowFields = { startMs: copyNumber, endMs: copyNumber };
const baseFields = {
  kind: copyString,
  owner: copyString,
  namespace: optional(nullable(copyString)),
  actionId: copyString,
  origin: copyString,
};
const factFields = {
  identity: { ...baseFields, memoryId: copyString, throughRevision: optional(copyNumber) },
  text: {
    ...baseFields, mode: copyString,
    legacyTextHash: optional(copyString),
    explicitSaveExemptAfterUs: optional(copyString),
    text: (/** @type {unknown} */ value, /** @type {boolean | undefined} */ trusted) => copyObject(value, textFields, trusted),
    sourceMemory: optional(nullable((value, trusted) => copyObject(value, sourceMemoryFields, trusted))),
  },
  session: {
    ...baseFields,
    session: (/** @type {unknown} */ value, /** @type {boolean | undefined} */ trusted) => copyObject(value, sessionFields, trusted),
  },
  window: {
    ...baseFields, client: nullable(copyString),
    window: (/** @type {unknown} */ value, /** @type {boolean | undefined} */ trusted) => copyObject(value, windowFields, trusted),
    unknownTime: optional((value) => {
      if (value !== true) invalidInput();
      return value;
    }),
    anchor: optional(copyString),
  },
  rawSpan: {
    ...baseFields, sessionKeyHash: copyString, messageKey: copyString,
    startUtf16: copyNumber, endUtf16: copyNumber, contentDigest: copyString,
  },
};

/** @param {unknown} fact */
function snapshotFact(fact) {
  try {
    assertPlainObject(fact);
    const kind = readField(fact, "kind");
    if (typeof kind !== "string" || !Object.hasOwn(factFields, kind)) invalidInput();
    const snapshot = Object.create(null);
    snapshot.kind = kind;
    return copyFields(fact, factFields[/** @type {keyof typeof factFields} */ (kind)], snapshot);
  } catch {
    // Reflection on a revoked proxy or a throwing trap is invalid input too.
    invalidInput();
  }
}

/** @param {readonly TextDigest[]} digests */
export function canonicalDigests(digests) {
  return sortDigests(digests, digestTarget);
}

/** @param {readonly TextDigest[]} digests @param {(digest: TextDigest) => unknown[]} target */
function sortDigests(digests, target) {
  return [...digests].sort((a, b) => (
    compareUtf8(a.alg, b.alg) || compareUtf8(a.value, b.value) ||
    compareUtf8(JSON.stringify(target(a)), JSON.stringify(target(b)))
  ));
}

/** @param {TextDigest} digest */
function digestTarget({ alg, value, keyId, label, pipeline, redactionVersion }) {
  return [alg, value, keyId, label ?? pipeline, pipeline, redactionVersion];
}

/** @param {TextDigest} digest */
function historicalDigestTarget(digest) {
  return digest.label === undefined ? [digest.alg, digest.value] : digestTarget(digest);
}

/** @param {SuppressionFact} fact The validated snapshot. @param {boolean} [historical] */
function encodeSlot(fact, historical = false) {
  return JSON.stringify([fact.namespace ?? null, ...slotTarget(fact, historical)]);
}

/** @param {SuppressionFact} fact @param {boolean} historical @returns {unknown[]} */
function slotTarget(fact, historical) {
  switch (fact.kind) {
    case "identity":
      return ["identity", fact.memoryId, fact.throughRevision ?? null];
    case "text": {
      const target = historical ? historicalDigestTarget : digestTarget;
      const digests = sortDigests(fact.text.digests, target).map(target);
      const targetFields = ["text", fact.mode, digests, fact.sourceMemory?.id ?? null];
      if (fact.legacyTextHash !== undefined) targetFields.push(fact.legacyTextHash);
      return targetFields;
    }
    case "session": {
      const { session } = fact;
      return "sessionId" in session
        ? ["session", session.client, "id", session.sessionId]
        : ["session", session.client, "hash", session.sessionKeyHash];
    }
    case "window":
      return [
        "window", fact.client, fact.window.startMs, fact.window.endMs, fact.unknownTime === true, fact.anchor ?? null,
      ];
    case "rawSpan":
      return ["rawSpan", fact.sessionKeyHash, fact.messageKey, fact.startUtf16, fact.endUtf16];
  }
}

/** @param {unknown} value A value in the snapshot. */
function assertStorableValues(value) {
  // Unicode mode matches surrogate code units only when they are unpaired.
  if (typeof value === "string" && /[\u0000\uD800-\uDFFF]/u.test(value)) invalidInput();
  if (typeof value === "number" && !Number.isFinite(value)) invalidInput();
  if (value !== null && typeof value === "object") {
    for (const field of Array.isArray(value) ? value : Object.values(value)) assertStorableValues(field);
  }
}

/** @param {SuppressionFact} fact The snapshot already checked by core. */
function assertStorableFact(fact) {
  assertStorableValues(fact);
  if (fact.kind === "text") {
    const { digests, embedding, shingles, keyId } = fact.text;
    if (digests.some(({ redactionVersion }) => redactionVersion > 2147483647)) invalidInput();
    if (fact.mode === "full") {
      if (embedding != null && (embedding.length !== 1536 || embedding.some((x) => Math.abs(x) > MAX_FLOAT4))) {
        invalidInput();
      }
      if (shingles?.length && !keyId) invalidInput();
    }
  }
}

/** @param {unknown} candidate */
function prepareFact(candidate) {
  const snapshot = validateSuppressionFact(snapshotFact(candidate), { preimageByteLengths: "write" });
  assertStorableFact(snapshot);
  const historicalSlot = encodeSlot(snapshot, true);
  const fact = withFactDigestLabels(snapshot);
  const slot = encodeSlot(fact);
  if (encoder.encode(slot).byteLength > 8192) invalidInput();
  return { fact, slot, historicalSlot };
}

/** @param {SuppressionFact} fact */
function withFactDigestLabels(fact) {
  if (fact.kind !== "text" || !fact.text.digests.some(d => d.keyId !== null && d.label === undefined)) return fact;
  const { digests, preimageByteLengths, ...text } = fact.text;
  const labelled = digests.map(digest => digest.keyId !== null && digest.label === undefined
    ? { ...digest, label: digest.pipeline } : digest);
  const unique = new Map(labelled.map(digest => [JSON.stringify(digestTarget(digest)), digest]));
  const lengths = preimageByteLengths && unique.size === digests.length ? {
    ...preimageByteLengths,
    aliases: Object.fromEntries(labelled.map((digest, index) =>
      [textDigestTuple(digest), preimageByteLengths.aliases[textDigestTuple(digests[index])]])),
  } : undefined;
  return { ...fact, text: { ...text, digests: [...unique.values()], ...(lengths && { preimageByteLengths: lengths }) } };
}

/** @param {SuppressionFact} fact */
export function factSlot(fact) {
  return prepareFact(fact).slot;
}

/** @param {SuppressionFact} fact @param {string} slot */
export function matchesFactSlot(fact, slot) {
  const snapshot = validateSuppressionFact(snapshotFact(fact));
  return matchesDecodedFactSlotValue(snapshot, slot);
}

/** @param {SuppressionFact} fact Validated, adapter-owned JSON data. @param {string} slot */
export function matchesDecodedFactSlot(fact, slot) {
  const kind = fact.kind;
  copyFields(fact, factFields[kind], undefined);
  return matchesDecodedFactSlotValue(fact, slot);
}

/** @param {SuppressionFact} fact @param {string} slot */
function matchesDecodedFactSlotValue(fact, slot) {
  assertStorableFact(fact);
  return typeof slot === "string" && encoder.encode(slot).byteLength <= 8192 &&
    (encodeSlot(withFactDigestLabels(fact)) === slot || encodeSlot(fact, true) === slot);
}

/** @param {unknown} candidate */
export async function buildFactStorage(candidate) {
  const { fact, slot, historicalSlot } = prepareFact(candidate);
  const mode = fact.kind === "text" ? fact.mode : null;
  const lookup = fact.kind === "text" && mode === "full" ? fact.text : null;
  return {
    fact,
    owner: fact.owner,
    actionId: fact.actionId,
    origin: fact.origin,
    kind: fact.kind,
    mode,
    slot,
    slotHash: await slotHash(slot),
    historicalSlot,
    historicalSlotHash: historicalSlot === slot ? null : await slotHash(historicalSlot),
    body: factBody(fact),
    embedding: lookup?.embedding == null ? null : JSON.stringify(lookup.embedding),
    shingles: lookup?.shingles?.length ? lookup.shingles : null,
    keyId: lookup?.keyId ?? null,
    digests: fact.kind === "text" ? fact.text.digests : [],
  };
}

/** @param {string} slot */
export async function slotHash(slot) {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(slot));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
