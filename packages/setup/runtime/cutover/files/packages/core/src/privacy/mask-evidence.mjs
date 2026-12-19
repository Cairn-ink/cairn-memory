import { CONTAINMENT_THRESHOLD } from "../decisions.mjs";
import { factBody } from "../suppression-fact.mjs";
import { shingleGrams } from "./fingerprint.mjs";
import { cleanContent, normalizeForHash } from "./text.mjs";

/** @import { TextFact } from "../suppression-fact.mjs" */
/** @import { Scope } from "../ports/common.d.ts" */
/** @import { FingerprintKey } from "./fingerprint.mjs" */
/** @import { MaskedAnchorPlan, MaskedReadFact } from "./mask-evidence.mjs" */

const marker = "[redacted]";
export const interiorMaskGrams = shingleGrams(marker);

/** @param {string} gram */
const hasBracket = gram => gram.includes("[") || gram.includes("]");

/** @param {string} gram */
const isAnchor = gram => !hasBracket(gram) && !interiorMaskGrams.has(gram);

/** @param {TextFact} fact */
export function hasMaskEvidence(fact) {
  const spans = fact.text?.maskedSpans;
  return spans !== undefined && Number.isSafeInteger(spans) && spans > 0;
}

// Presence is owner-wide. Only forget facts can veto a dependent through
// a source. Other origins still activate the independent excerpt readers.
/** @param {Iterable<import("../index.mjs").StoredFact>} stored @param {Scope["owner"]} owner */
export function deliveryMaskFacts(stored, owner) {
  /** @type {Map<Scope["namespace"], import("../index.mjs").StoredFact[]> | undefined} */
  let scopes;
  for (const item of stored) {
    const { fact } = item;
    if (fact.owner !== owner || fact.kind !== "text" || !hasMaskEvidence(fact)) continue;
    scopes ??= new Map();
    if (fact.origin !== "forget") continue;
    const namespace = fact.namespace ?? null;
    let facts = scopes.get(namespace);
    if (!facts) scopes.set(namespace, facts = []);
    facts.push(item);
  }
  return scopes;
}

/** @param {string} text @param {Iterable<string>} preimages @param {boolean} unknownDigest */
export function maskComparisonEvidence(text, preimages, unknownDigest) {
  const normalized = normalizeForHash(text);
  const maskedSpans = normalized.split(marker).length - 1;
  if (maskedSpans === 0) return {};
  const grams = shingleGrams(normalized);
  const bracketGrams = [...grams].filter(gram => hasBracket(gram) && !interiorMaskGrams.has(gram)).length;
  let exactAnchors;
  if (!unknownDigest) {
    for (const preimage of new Set(preimages)) {
      // The digest pipelines already normalized these strings. Lowercasing
      // can expose new NFKC compositions, so normalizing again changes grams.
      const count = [...shingleGrams(preimage)]
        .filter(gram => isAnchor(gram) && grams.has(gram)).length;
      exactAnchors = Math.min(exactAnchors ?? count, count);
    }
  }
  return { maskedSpans, bracketGrams, exactAnchors: exactAnchors ?? 0 };
}

/** @param {number} denominator @param {number} bracketGrams @param {number} exactAnchors */
export function maskedAnchorFloor(denominator, bracketGrams, exactAnchors) {
  // Invert compareShingles' inclusive ratio and shared > 0 checks.
  const threshold = CONTAINMENT_THRESHOLD - 1e-12;
  const below = Math.floor(denominator * threshold);
  const shared = Math.max(1, below / denominator >= threshold ? below : below + 1);
  return Math.min(shared - bracketGrams, exactAnchors);
}

/** @param {string} raw @returns {Set<string> | null} */
export function rawAnchorGrams(raw) {
  const cleaned = cleanContent(raw);
  const normalized = cleaned.normalize("NFKC");
  if (normalized.includes("Σ") || Array.from(cleaned, point => point.normalize("NFKC")).join("") !== normalized) {
    return null;
  }
  return new Set([...shingleGrams(normalizeForHash(normalized))].filter(isAnchor));
}

/** @param {Scope} scope @param {readonly MaskedReadFact[]} facts */
export function anchorPlanBinding(scope, facts) {
  try {
    return JSON.stringify([scope.owner, scope.namespace, facts.map(fact =>
      [fact.owner, fact.actionId, fact.factId, fact.incarnation, factBody(fact)])]);
  } catch {
    // A non-canonical input cannot prove a skip.
    return undefined;
  }
}

/** @type {WeakMap<MaskedAnchorPlan, {
 * binding: string, keyId: string, signingKey: CryptoKey, inputs: ReadonlySet<string>, skips: ReadonlySet<number>
 * }>} */
const anchorPlans = new WeakMap();

/** @param {string} binding @param {FingerprintKey} key
 * @param {ReadonlySet<string>} inputs @param {ReadonlySet<number>} skips
 */
export function rememberAnchorPlan(binding, key, inputs, skips) {
  const plan = /** @type {MaskedAnchorPlan} */ (Object.freeze({}));
  anchorPlans.set(plan, { binding, keyId: key.id, signingKey: key.signingKey,
    inputs: new Set(inputs), skips: new Set(skips) });
  return plan;
}

/** @param {MaskedAnchorPlan | undefined} plan @param {Scope} scope
 * @param {readonly MaskedReadFact[]} facts @param {FingerprintKey | null | undefined} key
 */
export function matchingAnchorSkips(plan, scope, facts, key) {
  if (!plan || !key) return undefined;
  const result = anchorPlans.get(plan);
  if (!result || result.keyId !== key.id || result.signingKey !== key.signingKey ||
      result.binding !== anchorPlanBinding(scope, facts)) return undefined;
  return {
    covers: (/** @type {readonly string[]} */ texts) => texts.every(raw => result.inputs.has(raw)),
    skips: (/** @type {number} */ index) => result.skips.has(index),
  };
}

/** @param {TextFact} fact @param {TextFact["text"]["digests"]} digests */
export function withProjectedDigests(fact, digests) {
  const { exactAnchors: _exactAnchors, preimageByteLengths: _lengths, ...text } = fact.text;
  return { ...fact, text: { ...text, digests } };
}
