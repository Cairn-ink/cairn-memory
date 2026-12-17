import { CoreError } from "./errors.mjs";
import { compareUtf8 } from "./utf8.mjs";

// One SuppressionFact union for every store. Facts are permanent. A retry of the same fact
// (same incarnation) returns the original; a different incarnation for the same fact slot is
// fact_conflict (hard error, the whole transaction rolls back). The incarnation hashes
// factIncarnationBody: the canonical body without a text fact's embedding or comparison
// metadata. Embeddings can vary and comparison metadata can be absent on an earlier
// write of the same fact. Stores keep the full factBody.
export const FACT_KINDS = Object.freeze(["identity", "text", "session", "window", "rawSpan"]);
export const FACT_ORIGINS = Object.freeze(["forget", "correct", "edit", "backfill", "import"]);
// exact: digest match only. full: digests + shingles + vector neighbours (where capable).
export const FACT_MODES = Object.freeze(["exact", "full"]);
export const DIGEST_PIPELINES = Object.freeze(["core", "hosted-v1", "engine-legacy"]);

const HEX = /^[0-9a-f]+$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
/** @param {unknown} value */
const isHex64 = (value) => typeof value === "string" && HEX64.test(value);

/** @returns {never} */
function fail() {
  throw new CoreError("invalid_input");
}
/** @param {unknown} v @param {number} [max] @returns {v is string} */
const str = (v, max = 512) => typeof v === "string" && v.length > 0 && v.length <= max;
/** @param {unknown} v */
const ms = (v) => Number.isSafeInteger(v);
/** @param {unknown} v */
const nat = (v) => Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0;

/** @param {any} s */
function validateSessionRef(s) {
  if (!s || typeof s !== "object" || !str(s.client, 128)) fail();
  const plain = "sessionId" in s;
  const hashed = "sessionKeyHash" in s;
  if (plain === hashed) fail();
  if (plain ? !str(s.sessionId, 512) : !isHex64(s.sessionKeyHash)) fail();
}

/** @param {any} digests */
function validateDigests(digests) {
  if (!Array.isArray(digests) || digests.length === 0) fail();
  const seen = new Set();
  for (const d of digests) {
    if (!d || typeof d !== "object") fail();
    if (!isHex64(d.value) || !DIGEST_PIPELINES.includes(d.pipeline)) fail();
    if (!Number.isSafeInteger(d.redactionVersion) || d.redactionVersion < 1) fail();
    if (d.label === undefined) {
      if (d.alg !== "sha256" && d.alg !== "hmac") fail();
      if (d.alg === "hmac" ? !str(d.keyId, 64) : d.keyId !== null) fail();
    } else if (!str(d.alg) || !str(d.keyId, 64) || !str(d.label)) {
      fail();
    }
    const key = d.label === undefined ? `${d.alg}:${d.value}` :
      JSON.stringify([d.alg, d.keyId, d.label, d.pipeline, d.redactionVersion, d.value]);
    if (seen.has(key)) fail();
    seen.add(key);
  }
}

/** @param {unknown} values @param {(value: unknown) => boolean} isValid */
function validateArrayItems(values, isValid) {
  if (!Array.isArray(values)) fail();
  const length = Object.getOwnPropertyDescriptor(values, "length")?.value;
  if (!Number.isInteger(length) || length < 0 || length > 0xffff_ffff) fail();
  for (let index = 0; index < length; index++) {
    const item = Object.getOwnPropertyDescriptor(values, index);
    if (!item || !Object.hasOwn(item, "value") || !isValid(item.value)) fail();
  }
}

/** @param {import("./suppression-fact.mjs").TextDigest} digest */
export function textDigestTuple({ alg, value, pipeline, redactionVersion, keyId, label }) {
  return JSON.stringify([alg, value, pipeline, redactionVersion, keyId, label ?? null]);
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function metadataFields(value) {
  if (value === null || typeof value !== "object") fail();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) fail();
  const fields = /** @type {Record<string, unknown>} */ (Object.create(null));
  for (const name of Reflect.ownKeys(value)) {
    if (typeof name !== "string") fail();
    const field = Object.getOwnPropertyDescriptor(value, name);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) fail();
    fields[name] = field.value;
  }
  return fields;
}

/** @param {unknown} value @returns {import("./suppression-fact.mjs").PreimageByteLengths} */
export function copyPreimageByteLengths(value) {
  const fields = metadataFields(value);
  const { version, aliases, attested, ...extra } = fields;
  if (version !== 1 || (attested !== true && Object.hasOwn(fields, "attested")) || Object.keys(extra).length) fail();
  const lengths = metadataFields(aliases);
  for (const length of Object.values(lengths)) {
    if (!Number.isSafeInteger(length) || /** @type {number} */ (length) <= 0) fail();
  }
  return { version, aliases: /** @type {Record<string, number>} */ (lengths), ...(attested && { attested }) };
}

/** @param {import("./suppression-fact.mjs").TextFact["text"]} text */
function checkedPreimageByteLengths(text) {
  const field = Object.getOwnPropertyDescriptor(text, "preimageByteLengths");
  if (!field) return undefined;
  if (!field.enumerable || !Object.hasOwn(field, "value")) fail();
  const lengths = copyPreimageByteLengths(field.value);
  if (Object.keys(lengths.aliases).length !== text.digests.length ||
      !text.digests.every(digest => Object.hasOwn(lengths.aliases, textDigestTuple(digest)))) fail();
  return lengths;
}

/**
 * Validates a fact before it reaches a store. Never inspects or returns content.
 * @param {unknown} fact
 * @param {{preimageByteLengths?: "read" | "write"}} [options] Storage boundary for acceleration evidence.
 */
export function validateSuppressionFact(fact, { preimageByteLengths: boundary } = {}) {
  if (!fact || typeof fact !== "object") fail();
  const f = /** @type {Record<string, any>} */ (fact);
  if (!str(f.owner) || !str(f.actionId, 128) || !FACT_KINDS.includes(f.kind) || !FACT_ORIGINS.includes(f.origin)) fail();
  if (f.namespace !== undefined && f.namespace !== null && !str(f.namespace)) fail();
  if (f.legacyTextHash !== undefined && (f.kind !== "text" || !str(f.legacyTextHash) ||
    (f.mode === "exact" ? f.origin !== "edit" : f.origin === "edit"))) fail();
  const exemptAfterUs = f.explicitSaveExemptAfterUs;
  if (exemptAfterUs !== undefined && (f.kind !== "text" || f.mode !== "full" ||
    (exemptAfterUs !== "infinity" && (
      (f.origin !== "forget" && f.origin !== "correct" && f.origin !== "backfill") ||
      (exemptAfterUs !== "-infinity" &&
        (typeof exemptAfterUs !== "string" || !/^(?:0|-?[1-9][0-9]*)$/u.test(exemptAfterUs)))
    )))) fail();
  switch (f.kind) {
    case "identity":
      if (!str(f.memoryId, 512)) fail();
      if (f.throughRevision !== undefined && !nat(f.throughRevision)) fail();
      break;
    case "text": {
      if (!FACT_MODES.includes(f.mode)) fail();
      const t = f.text;
      if (!t || typeof t !== "object") fail();
      validateDigests(t.digests);
      if (t.sentenceMacs !== undefined) {
        const { version, keyId, whole, values, proof } = metadataFields(t.sentenceMacs);
        if (f.mode !== "exact" || !nat(version) || !str(keyId, 64) || !isHex64(proof) ||
            !t.digests.some((/** @type {import("./suppression-fact.mjs").TextDigest} */ d) =>
              d.alg === "hmac" && d.pipeline === "core" && d.keyId === keyId && d.value === whole)) fail();
        validateArrayItems(values, isHex64);
      }
      const { shingles, embedding, maskedSpans, bracketGrams, exactAnchors } = t;
      if (maskedSpans !== undefined && (!nat(maskedSpans) || maskedSpans === 0)) fail();
      if (bracketGrams !== undefined && !nat(bracketGrams)) fail();
      if (exactAnchors !== undefined && !nat(exactAnchors)) fail();
      if (shingles != null) validateArrayItems(shingles, (item) => typeof item === "string" && HEX.test(item));
      if (embedding != null) validateArrayItems(embedding, Number.isFinite);
      if (t.keyId !== undefined && t.keyId !== null && !str(t.keyId, 64)) fail();
      if (f.sourceMemory !== undefined && f.sourceMemory !== null &&
        (!str(f.sourceMemory.id, 512) || !ms(f.sourceMemory.createdAtMs))) fail();
      if (boundary === "read") {
        // A stored body with invalid acceleration evidence is still a fact.
        try {
          checkedPreimageByteLengths(t);
        } catch {
          const { preimageByteLengths: _lengths, ...text } = t;
          fact = { ...f, text };
        }
      } else {
        const lengths = checkedPreimageByteLengths(t);
        if (boundary === "write" && lengths) {
          // Only the engine may record attestation at the storage boundary.
          const { attested: _attested, ...preimageByteLengths } = lengths;
          fact = { ...f, text: { ...t, preimageByteLengths } };
        }
      }
      break;
    }
    case "session":
      validateSessionRef(f.session);
      break;
    case "window": {
      if (f.client !== null && !str(f.client, 128)) fail();
      const w = f.window;
      // Legacy hosted windows may predate the epoch; only ordering is required.
      if (!w || !ms(w.startMs) || !ms(w.endMs) || w.endMs <= w.startMs) throw new CoreError("invalid_window");
      if (f.unknownTime !== undefined && f.unknownTime !== true) fail();
      if (f.anchor !== undefined && f.anchor !== "pm30min") fail();
      break;
    }
    case "rawSpan":
      if (!isHex64(f.sessionKeyHash) || !str(f.messageKey, 512) || !isHex64(f.contentDigest)) fail();
      if (!nat(f.startUtf16) || !nat(f.endUtf16) || f.endUtf16 <= f.startUtf16) fail();
      break;
    default:
      fail();
  }
  return /** @type {import("./suppression-fact.mjs").SuppressionFact} */ (fact);
}

/** @param {unknown} value @returns {unknown} */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const v = /** @type {Record<string, unknown>} */ (value)[key];
      if (v !== undefined) out[key] = canonical(v);
    }
    return out;
  }
  return value;
}

/**
 * Order of a text fact's digests in its body: alg, then value (the set key), then the
 * remaining fields, so the order is deterministic even for input that skipped validation.
 * @param {any} x @param {any} y
 */
function compareDigests(x, y) {
  return compareUtf8(String(x.alg), String(y.alg)) || compareUtf8(String(x.value), String(y.value)) ||
    compareUtf8(String(x.pipeline), String(y.pipeline)) ||
    compareUtf8(String(x.redactionVersion), String(y.redactionVersion)) ||
    compareUtf8(String(x.keyId), String(y.keyId)) ||
    compareCodeUnits(JSON.stringify(x), JSON.stringify(y));
}

/** Last-resort total order (UTF-16 code units), e.g. for lone surrogates that share UTF-8 bytes. */
function compareCodeUnits(/** @type {string} */ a, /** @type {string} */ b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Canonical JSON of the full fact body without owner and actionId: what a store keeps.
 * @param {import("./suppression-fact.mjs").SuppressionFact} fact
 */
export function factBody(fact) {
  const { owner: _owner, actionId: _actionId, ...body } = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (fact));
  // A text fact's digests are a set: order them by (alg, value) so the same set always
  // yields the same incarnation. Other arrays keep their given order.
  const text = /** @type {{ digests?: unknown } | undefined} */ (body.text);
  if (body.kind === "text" && text && Array.isArray(text.digests)) {
    body.text = { ...text, digests: [...text.digests].sort(compareDigests) };
  }
  return JSON.stringify(canonical(body));
}

/**
 * Canonical JSON that the incarnation hashes (ClockAndHash) before SuppressionStore.writeFact:
 * factBody without a text fact's embedding or comparison metadata. The store keeps
 * these fields without making them part of the identity of the fact.
 * @param {import("./suppression-fact.mjs").SuppressionFact} fact
 */
export function factIncarnationBody(fact) {
  // Derived from factBody's own canonical output, so it sees exactly what factBody saw.
  const body = factBody(fact);
  const parsed = JSON.parse(body);
  if (parsed.kind !== "text" || !parsed.text || typeof parsed.text !== "object") return body;
  delete parsed.text.embedding;
  delete parsed.text.sentenceMacs;
  delete parsed.text.preimageByteLengths;
  delete parsed.text.maskedSpans;
  delete parsed.text.bracketGrams;
  delete parsed.text.exactAnchors;
  return JSON.stringify(parsed);
}

/**
 * Fill only absent comparison evidence on a same-incarnation retry. Verify the
 * evidence inputs as well because the caller supplies the incarnation.
 * @param {import("./suppression-fact.mjs").SuppressionFact} previous
 * @param {import("./suppression-fact.mjs").SuppressionFact} incoming
 * @returns {Partial<import("./suppression-fact.mjs").MaskComparisonEvidence> | undefined}
 */
export function missingMaskComparisonEvidence(previous, incoming) {
  if (previous.kind !== "text" || incoming.kind !== "text" || incoming.text.maskedSpans === undefined) return;
  const oldText = previous.text;
  const newText = incoming.text;
  const names = /** @type {const} */ (["maskedSpans", "bracketGrams", "exactAnchors"]);
  if (!names.some(name => oldText[name] === undefined && newText[name] !== undefined)) return;
  if (names.some(name => oldText[name] !== undefined && newText[name] !== undefined && oldText[name] !== newText[name])) return;
  const matchInputs = (/** @type {import("./suppression-fact.mjs").TextFact["text"]} */ text) =>
    JSON.stringify(canonical([text.keyId ?? null, text.shingles ?? null,
      text.digests.map(digest => digest.keyId === null ? digest : { ...digest, label: digest.label ?? digest.pipeline })
        .sort(compareDigests)]));
  if (matchInputs(oldText) !== matchInputs(newText)) return;
  return Object.fromEntries(names.filter(name => oldText[name] === undefined && newText[name] !== undefined)
    .map(name => [name, newText[name]]));
}
