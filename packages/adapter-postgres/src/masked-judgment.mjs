export { deliveryMaskFacts } from "../../core/src/privacy/mask-evidence.mjs";
import { readTimeMaskedPassageWithholding } from "../../core/src/privacy/legacy-passages.mjs";
import { readTimeMaskedTextWithholding } from "../../core/src/privacy/withholds.mjs";
import { CoreError } from "../../core/src/errors.mjs";
import { CREATED_AT_US } from "./memory-rows.mjs";
import { cachedMaskVerdict, maskDigest, regroupMaskKeys } from "./regroup-mask-cache.mjs";
import { decodeCoreFact } from "./memory-visibility.mjs";

/** @import { FingerprintKey, StoredFact, TextFact } from "../../core/src/index.mjs" */
/** @import { RetainedDigester } from "../../core/src/ports/privacy.d.ts" */
/** @import { Scope } from "../../core/src/ports/index.d.ts" */
/** @import { MaskedTextJudge, MaskedTextJudgmentOptions, MaskedTextSurface } from "./masked-judgment.d.mts" */

const PERSONAL_MARKED_TEXT = `kind = 'text'
    AND body ->> 'namespace' IS NULL AND (body -> 'text') ? 'maskedSpans'`;
const MARKED_FACTS = `SELECT user_id, fact_id, action_id, incarnation, epoch::text, body,
  ${CREATED_AT_US}::text AS created_at_us, kind, origin, mode, slot
  FROM core_suppression_facts
  WHERE user_id = ANY($1::text[]) AND ${PERSONAL_MARKED_TEXT}
  ORDER BY user_id, epoch::bigint`;

export const MARKED_CARD_FACTS = `SELECT 1 FROM core_suppression_facts
  WHERE user_id = $1 AND ${PERSONAL_MARKED_TEXT} LIMIT 1`;

/** @param {import("./memory-rows.mjs").Query} query @param {string} owner */
export async function hasMarkedCardFacts(query, owner) {
  const { rows } = await query(MARKED_CARD_FACTS, [owner]);
  return rows.length !== 0;
}

/** @type {MaskedTextJudge} */
const clear = async () => "clear";
/** @type {MaskedTextJudge} */
const unavailable = async () => "unavailable";

/** @param {readonly MaskedTextJudge[]} judges @returns {MaskedTextJudge} */
function combine(judges) {
  return async texts => {
    let result = "clear";
    for (const judge of judges) {
      const verdict = await judge(texts);
      if (verdict === "masked") return verdict;
      if (verdict === "unavailable") result = verdict;
    }
    return result;
  };
}

/** @param {readonly StoredFact[]} facts */
function markedTextFacts(facts) {
  return facts.flatMap(({ fact, factId, incarnation }) =>
    fact.kind === "text" && fact.text.maskedSpans !== undefined ? [{ ...fact, factId, incarnation }] : []);
}

const encoder = new TextEncoder();

/** A core HMAC signer for a loaded key other than the active one.
 * @param {FingerprintKey} key @returns {RetainedDigester} */
export function retainedDigester(key) {
  return {
    alg: "hmac", keyId: key.id, label: "core",
    async mac(text) {
      const signed = await crypto.subtle.sign("HMAC", key.signingKey, encoder.encode(text));
      return Array.from(new Uint8Array(signed), byte => byte.toString(16).padStart(2, "0")).join("");
    },
  };
}

/**
 * The owner's loaded key ring for both masked comparisons, as in the memory twin: the active
 * key (first in the owner's list) plus a retained digester for each other key that a marked
 * fact uses, as its top-level shingle key or on a keyed digest. The keyless work cap applies
 * only when the owner has no readable key. A key that a fact needs but the owner cannot load
 * leaves the comparison unavailable.
 * @param {readonly TextFact[]} facts @param {readonly FingerprintKey[]} keys
 */
function maskedKeyRing(facts, keys) {
  const fingerprintKey = keys[0] ?? null;
  const byId = new Map(keys.map(key => [key.id, key]));
  const required = new Set(facts.flatMap(({ text }) => [
    ...(text.keyId != null ? [text.keyId] : []),
    ...text.digests.flatMap(({ keyId }) => keyId != null ? [keyId] : []),
  ]));
  /** @type {RetainedDigester[]} */
  const digesters = [];
  for (const id of required) {
    const key = byId.get(id);
    if (!key) throw new CoreError("fingerprint_unavailable");
    if (key !== fingerprintKey) digesters.push(retainedDigester(key));
  }
  return { fingerprintKey, ...(digesters.length && { digesters }) };
}

/**
 * @param {Scope} scope
 * @param {ReturnType<typeof markedTextFacts>} facts
 * @param {() => readonly FingerprintKey[] | Promise<readonly FingerprintKey[]>} loadKeys
 * @param {MaskedTextSurface | "delivery"} surface
 * @returns {Promise<MaskedTextJudge>}
 */
async function prepareOwner(scope, facts, loadKeys, surface) {
  try {
    const ring = maskedKeyRing(facts, await loadKeys());
    const delivery = surface === "delivery";
    const raw = surface === "raw" || delivery;
    /** @type {ReturnType<typeof readTimeMaskedPassageWithholding> | undefined} */
    let unplanned;
    const readText = await readTimeMaskedTextWithholding(scope, facts, async () => ring,
      raw ? { allOrigins: true, legacyPassages: false, shareSpellings: delivery } : { allOrigins: true });
    return async texts => {
      try {
        const shaInputs = texts;
        const { outcome, plan, memo } = await readText.detailed(texts, shaInputs);
        if (!raw || outcome !== "clear") return outcome;
        const readPassage = plan || !delivery
          ? readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey: ring.fingerprintKey, plan })
          : (unplanned ??= readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey: ring.fingerprintKey }));
        return readPassage.detailed(shaInputs, memo);
      } catch {
        return "unavailable";
      }
    };
  } catch {
    return unavailable;
  }
}

/** @param {MaskedTextJudgmentOptions} options @returns {import("./masked-judgment.d.mts").MaskedTextJudgment} */
export function createMaskedTextJudgment({ fingerprintKeys }) {
  return {
    async prepare(query, owners, { surface }) {
      const requested = [...new Set(owners)];
      if (requested.length === 0) return { judge: clear };
      try {
        const { rows } = await query(MARKED_FACTS, [requested]);
        if (rows.length === 0) return { judge: clear };
        const judges = await Promise.all([...Map.groupBy(rows, row => row.user_id)].map(async ([owner, rows]) => {
          if (!requested.includes(owner)) return unavailable;
          const facts = markedTextFacts(rows.map(row => decodeCoreFact(row, owner)));
          if (!facts.length) return unavailable;
          return prepareOwner({ owner, namespace: null }, facts, () => fingerprintKeys?.(owner) ?? [], surface);
        }));
        return { judge: combine(judges) };
      } catch {
        return { judge: unavailable };
      }
    },
  };
}

/**
 * A masked comparison over facts a reader has already loaded, or undefined when none is marked.
 * @param {Scope} scope @param {readonly StoredFact[]} facts
 * @param {() => readonly FingerprintKey[] | Promise<readonly FingerprintKey[]>} loadKeys
 * @param {MaskedTextSurface | "delivery"} surface
 * @returns {MaskedTextJudge | undefined}
 */
export function createMaskedFactCheck(scope, facts, loadKeys, surface) {
  const marked = markedTextFacts(facts);
  if (marked.length === 0) return;
  /** @type {ReturnType<typeof prepareOwner> | undefined} */
  let prepared;
  return async texts => (await (prepared ??= prepareOwner(scope, marked, loadKeys, surface)))(texts);
}

/**
 * @param {Scope} scope @param {readonly StoredFact[]} facts
 * @param {ReturnType<typeof regroupMaskKeys>} keys
 * @param {import("./regroup-mask-cache.mjs").RegroupMaskCache} cache
 */
export function createRegroupReceiptCheck(scope, facts, keys, cache) {
  const marked = facts.filter(({ fact }) => fact.kind === "text" && fact.text.maskedSpans !== undefined);
  if (!marked.length) return;
  const factKey = maskDigest(marked);
  const check = /** @type {MaskedTextJudge} */ (createMaskedFactCheck(scope, marked, keys.load, "raw"));
  /** @param {readonly string[]} texts @param {unknown} evidence */
  return async (texts, evidence) => {
    const key = await keys.digest();
    if (key === undefined) {
      cache.miss?.();
      return check(texts);
    }
    return cachedMaskVerdict(cache, scope.owner, maskDigest(["raw", scope.namespace, factKey, key, evidence]), () => check(texts));
  };
}

/** Reuse the personal facts and keys already loaded by the Raw verdict.
 * @param {Scope} scope @param {readonly StoredFact[]} facts
 * @param {import("./regroup-mask-cache.mjs").RegroupMaskCache} [cache]
 */
export function createMaskedRawRead(scope, facts, cache) {
  if (!markedTextFacts(facts).length) return;
  /** @type {readonly FingerprintKey[] | undefined} */
  let loaded;
  const load = () => loaded ?? [];
  const cached = cache && createRegroupReceiptCheck(scope, facts, regroupMaskKeys(load), cache);
  const check = cached ?? /** @type {MaskedTextJudge} */ (createMaskedFactCheck(scope, facts, load, "raw"));
  return async (/** @type {string} */ content, /** @type {readonly FingerprintKey[]} */ keys,
    /** @type {unknown} */ address) => {
    loaded ??= keys;
    return check([content], cached && [address, maskDigest(content)]);
  };
}
