import { CoreError, factHidesRow, isCoreError, legacyExactMac, prepareCoreText, withholdsAnyPassage } from "../../core/src/index.mjs";
import { fingerprintMemoryPassages } from "../../core/src/privacy/fingerprint.mjs";
import { copyArray, copyPositions } from "./capture-input.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";

/** @import { CaptureMessage } from "../../core/src/ports/capture.d.ts" */
/** @import { Scope } from "../../core/src/ports/common.d.ts" */
/** @import { StoredFact } from "../../core/src/suppression-fact.mjs" */
/** @import { RawOptions } from "./raw-options.d.mts" */

/** @param {unknown} options @param {number} length @param {boolean} [forgetOnly] */
export function copyWithheldPositions(options, length, forgetOnly = false) {
  if (!forgetOnly && options === undefined) return withForgotten(new Set(), new Set());
  if (!options || typeof options !== "object") throw new CoreError("invalid_input");
  const prototype = Object.getPrototypeOf(options);
  const keys = Reflect.ownKeys(options);
  if ((prototype !== Object.prototype && prototype !== null) ||
      keys.some(key => key !== "forgotten" && (forgetOnly ? key !== "originals" && key !== "keyOnly" : key !== "withheld")) ||
      (forgetOnly && !keys.includes("forgotten"))) throw new CoreError("invalid_input");
  const withheld = forgetOnly ? new Set() : readPositions(options, "withheld");
  const forgotten = readPositions(options, "forgotten");
  if (forgetOnly) {
    // Postgres uses R2's positions on the ordinary deny-only path.
    for (const position of readPositions(options, "keyOnly")) forgotten.add(position);
  } else {
    for (const position of forgotten) if (!withheld.has(position)) throw new CoreError("invalid_input");
  }
  const originalValues = forgetOnly ? arrayField(options, "originals") : undefined;
  const originals = originalValues === undefined ? undefined : copyArray(originalValues);
  if (originals && (originals.length !== length || originals.some(value => typeof value !== "string"))) {
    throw new CoreError("invalid_input");
  }
  return withForgotten(withheld, forgotten, /** @type {string[] | undefined} */ (originals));

  /** @param {object} input @param {"withheld" | "forgotten" | "originals" | "keyOnly"} field */
  function arrayField(input, field) {
    const slot = Object.getOwnPropertyDescriptor(input, field);
    if (keys.includes(field) !== (slot !== undefined) || (field in input) !== (slot !== undefined)) {
      throw new CoreError("invalid_input");
    }
    if (!slot) return undefined;
    if (!Object.hasOwn(slot, "value") || !Object.is(slot.value, Reflect.get(input, field)) ||
        !Array.isArray(slot.value) || slot.value.length > length) throw new CoreError("invalid_input");
    return slot.value;
  }

  /** @param {object} input @param {"withheld" | "forgotten" | "keyOnly"} field @returns {Set<number>} */
  function readPositions(input, field) {
    const positions = copyPositions(arrayField(input, field) ?? []);
    if (positions.some(position => position >= length)) throw new CoreError("invalid_input");
    return new Set(positions);
  }
}

/** @param {Set<number>} withheld @param {Set<number>} forgotten @param {readonly string[]} [originals] */
function withForgotten(withheld, forgotten, originals) {
  // Preserve the Set of withheld positions and expose the validated forget-only subset.
  return /** @type {Set<number> & { readonly forgotten: Set<number>, readonly originals?: readonly string[] }} */ (
    Object.defineProperties(withheld, { forgotten: { value: forgotten }, ...(originals && { originals: { value: originals } }) })
  );
}

/** @param {readonly StoredFact[]} facts @param {{scope: Scope, client: string, sessionId: string}} source
 * @param {RawOptions["hashSessionKey"]} hashSessionKey */
export function rawSpanFilter(facts, { scope, client, sessionId }, hashSessionKey) {
  const spans = facts.filter(({ fact }) => fact.kind === "rawSpan" && (fact.namespace ?? null) === scope.namespace);
  if (!spans.length) return () => false;
  let hash = "";
  try {
    hash = hashSessionKey?.(client, sessionId) ?? "";
  } catch {
    // The matcher treats unavailable session evidence as ineligible.
  }
  /** @param {Pick<CaptureMessage, "id">} message @param {number} [storedLength] */
  const withheld = ({ id }, storedLength) => spans.some(stored => {
    const { fact } = stored;
    // Raw imports are whole-message replays, including shorter copies of the original span.
    return fact.kind === "rawSpan" && factHidesRow(stored, {
      type: "raw", scope, source: { client, sessionId }, sessionKeyHash: hash, messageKey: id,
      startUtf16: storedLength === undefined ? fact.startUtf16 : 0,
      endUtf16: storedLength ?? fact.endUtf16,
    }) !== false;
  });
  return withheld;
}

/** @param {readonly StoredFact[]} factRows @param {Scope} scope @param {RawOptions["fingerprintKeys"]} fingerprintKeys
 * @param {boolean} [throwOnKeyFailure] */
export function createImportTextFilter(factRows, scope, fingerprintKeys, throwOnKeyFailure = false) {
  const facts = factRows.flatMap(({ fact }) =>
    fact.kind === "text" && (fact.namespace ?? null) === scope.namespace ? [fact] : []);
  if (!facts.length) return () => false;
  /** @type {Promise<Awaited<ReturnType<NonNullable<RawOptions["fingerprintKeys"]>>>> | undefined} */
  let keyRead;
  return async (/** @type {string} */ content) => {
    let readingKeys = true;
    try {
      const keys = await (keyRead ??= Promise.resolve(fingerprintKeys?.(scope.owner) ?? []));
      readingKeys = false;
      const hosted = keys.flatMap(({ key, pipeline }) => pipeline === "hosted-v1" ? [{
        alg: "hmac", keyId: key.id, label: pipeline,
        mac: (/** @type {string} */ text) => legacyExactMac(text, key, HOSTED_FINGERPRINT_LABELS),
      }] : []);
      const prepared = prepareCoreText(content);
      const byKey = [...new Map(keys.map(({ key }) => [key.id, key])).values()];
      const variants = await Promise.all((byKey.length ? byKey : [null]).map(key =>
        fingerprintMemoryPassages(content, prepared, key, undefined, hosted)));
      const exact = variants.flat().flatMap(({ digests }) => digests);
      return facts.some(fact => {
        const index = byKey.findIndex(key => key.id === fact.text.keyId);
        const passages = variants[Math.max(0, index)].map(passage => ({ ...passage, digests: exact }));
        const exactOnly = !byKey.length && fact.text.keyId == null && fact.text.shingles == null &&
          fact.text.digests.every(({ alg, keyId }) => alg === "sha256" && keyId === null);
        return withholdsAnyPassage(passages, [exactOnly ? { ...fact, mode: "exact" } : fact]);
      });
    } catch (error) {
      if (throwOnKeyFailure && (readingKeys || (isCoreError(error) && error.code === "fingerprint_unavailable"))) throw error;
      return true;
    }
  };
}
