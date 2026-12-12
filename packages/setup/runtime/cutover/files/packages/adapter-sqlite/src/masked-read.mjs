import { hasMaskEvidence, readTimeMaskedPassageWithholding, readTimeMaskedTextWithholding } from "../../core/src/routing/index.mjs";
import { ownerKey } from "./storage-values.mjs";

/** @import { StoredFact } from "@cairn-ink/core" */
/** @import { Scope } from "@cairn-ink/core/ports" */
/** @import { MaskedReadOutcome } from "@cairn-ink/core/routing" */
/** @typedef {() => Promise<MaskedReadOutcome>} MaskCheck */
/** @typedef {(scope: Scope, facts: readonly StoredFact[], content: string, allPassageOrigins?: boolean) => boolean} MaskRead */

const keyless = async () => ({ fingerprintKey: null });

/** A source's Raw ancestry can cross namespaces of the same owner.
 * @param {import("./storage-values.mjs").Connection} db @param {Scope["owner"]} owner */
export function hasOwnerMaskedFacts(db, owner) {
  return !!db.prepare(`SELECT 1 FROM cairn_suppression_facts
    WHERE owner_id = ? AND json_extract(body, '$.kind') = 'text'
      AND json_type(body, '$.text.maskedSpans') = 'integer'
      AND json_extract(body, '$.text.maskedSpans') > 0 LIMIT 1`).get(ownerKey(owner));
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts @param {boolean} [allPassageOrigins] */
export function maskedTextReader(scope, facts, allPassageOrigins = false) {
  if (!facts.some(({ fact }) => fact.kind === "text" && hasMaskEvidence(fact))) return;
  const textFacts = facts.flatMap(({ fact, factId, incarnation }) =>
    fact.kind === "text" ? [{ ...fact, factId, incarnation }] : []);
  /** @type {ReturnType<typeof readTimeMaskedTextWithholding> | undefined} */
  let reader;
  /** @type {ReturnType<typeof readTimeMaskedPassageWithholding> | undefined} */
  let keylessPassage;

  /** @param {string} content @returns {Promise<MaskedReadOutcome>} */
  return async content => {
    try {
      const text = await (reader ??= readTimeMaskedTextWithholding(scope, textFacts, keyless,
        { allOrigins: true, legacyPassages: false }));
      const texts = [content];
      const { outcome, plan } = await text.detailed(texts);
      if (outcome !== "clear") return outcome;
      const passage = plan
        ? readTimeMaskedPassageWithholding(scope, textFacts, { fingerprintKey: null, plan, allOrigins: allPassageOrigins })
        : (keylessPassage ??= readTimeMaskedPassageWithholding(scope, textFacts, { allOrigins: allPassageOrigins }));
      return passage.detailed(texts);
    } catch {
      return "unavailable";
    }
  };
}

export function createMaskReaders() {
  /** @type {WeakMap<readonly StoredFact[], Map<string, ReturnType<typeof maskedTextReader>>>} */
  const prepared = new WeakMap();
  /** @param {Scope} scope @param {readonly StoredFact[]} facts @param {boolean} allOrigins */
  return (scope, facts, allOrigins) => {
    let readers = prepared.get(facts);
    if (!readers) prepared.set(facts, readers = new Map());
    const key = JSON.stringify([scope.owner, scope.namespace, allOrigins]);
    if (!readers.has(key)) readers.set(key, maskedTextReader(scope, facts, allOrigins));
    return readers.get(key);
  };
}

/** @param {readonly MaskCheck[]} checks @returns {Promise<MaskedReadOutcome>} */
export async function maskedOutcome(checks) {
  for (const check of checks) {
    const outcome = await check();
    if (outcome !== "clear") return outcome;
  }
  return "clear";
}

/** Collect comparisons in the synchronous SQL scope and run them only after it closes.
 * @param {MaskCheck[]} checks @param {ReturnType<typeof createMaskReaders>} readers
 * @returns {MaskRead}
 */
export function collectMaskedReads(checks, readers) {
  return (scope, facts, content, allOrigins = false) => {
    const read = readers(scope, facts, allOrigins);
    if (read) checks.push(() => read(content));
    return false;
  };
}

/** Collect SQL evidence synchronously and defer masked comparisons until after the snapshot.
 * A caller can take the result immediately when there are no comparisons to run.
 * @template T, H @template {MaskRead | false | undefined} M
 * @template {boolean} [Immediate=false]
 * @param {M} mode @param {(read: MaskRead | false) => T} evaluate @param {H} hidden
 * @param {Immediate} [immediateIfSettled]
 * @returns {M extends undefined ? Promise<T | H> | (Immediate extends true ? T : never) : T}
 */
export function withMaskRead(mode, evaluate, hidden, immediateIfSettled) {
  function resolve() {
    /** @type {MaskCheck[]} */
    const checks = [];
    const candidate = evaluate(collectMaskedReads(checks, createMaskReaders()));
    return checks.length ? maskedOutcome(checks).then(outcome => outcome === "clear" ? candidate : hidden) : candidate;
  }
  async function resolveLater() {
    return resolve();
  }
  return /** @type {M extends undefined ? Promise<T | H> | (Immediate extends true ? T : never) : T} */ (
    mode !== undefined ? evaluate(mode) : immediateIfSettled ? resolve() : resolveLater()
  );
}

/** The projection can stop at a visible quota. Revisit it in the same transaction
 * when a hidden candidate frees a slot, using only results for the same evidence.
 * @template T @param {(masked: MaskRead) => Promise<T>} project
 * @returns {Promise<T>}
 */
export async function readMaskedProjection(project) {
  const readers = createMaskReaders();
  /** @type {Map<string, boolean>} */
  const resolved = new Map();
  /** @type {Map<string, MaskCheck>} */
  const pending = new Map();
  /** @type {MaskRead} */
  const masked = (scope, facts, content, allOrigins = false) => {
    const read = readers(scope, facts, allOrigins);
    if (!read) return false;
    const key = JSON.stringify([scope.owner, scope.namespace, allOrigins, facts.map(({ factId, incarnation, fact }) =>
      [factId, incarnation, fact.kind === "text" ? fact.text : null]), content]);
    if (resolved.has(key)) return resolved.get(key) === true;
    if (!pending.has(key)) pending.set(key, () => read(content));
    return false;
  };
  while (true) {
    const result = await project(masked);
    let changed = false;
    for (const [key, check] of pending) {
      const hidden = await check() !== "clear";
      resolved.set(key, hidden);
      changed ||= hidden;
    }
    if (!changed) return result;
    pending.clear();
  }
}


/** @param {MaskCheck[]} checks */
export function sourceDisposition(checks) {
  /** @type {ReturnType<typeof maskedOutcome> | undefined} */
  let result;
  return async () => {
    const outcome = await (result ??= maskedOutcome(checks));
    return outcome === "clear" ? undefined : outcome === "masked" ? /** @type {const} */ ("masked-only") : outcome;
  };
}

/** @template T @param {readonly {row: T, masked?: MaskCheck}[]} candidates @param {number} [limit] */
export async function resolveMaskedRows(candidates, limit = Infinity) {
  const visible = [];
  for (const { row, masked } of candidates) {
    if (masked && await masked() !== "clear") continue;
    visible.push(row);
    if (visible.length === limit) break;
  }
  return visible;
}
