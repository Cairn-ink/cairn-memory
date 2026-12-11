import { CoreError } from "../../core/src/errors.mjs";
import { StreamingSha256 } from "../../core/src/privacy/streaming-sha256.mjs";

/** @import { MaskedReadOutcome } from "../../core/src/routing/index.mjs" */
/** @import { Tx } from "../../core/src/index.mjs" */
/** @import { RegroupMaskPreparation } from "../../core/src/topics/regroup.d.mts" */

// Bound hosted owner retention and leave room for multiple facts and sources per topic.
export const REGROUP_MASK_OWNERS = 16;
export const REGROUP_MASK_ENTRIES = 16_384;

const encoder = new TextEncoder();

/** @param {unknown} value */
export function maskDigest(value) {
  const encoded = JSON.stringify(value, (_, part) => typeof part === "bigint" ? part.toString() : part);
  const hash = new StreamingSha256();
  hash.update(encoder.encode(encoded));
  return Array.from(hash.finish(), word => word.toString(16).padStart(8, "0")).join("");
}

export function createRegroupMaskCache() {
  /** @type {Map<string, Map<string, MaskedReadOutcome>>} */
  const owners = new Map();

  /** @param {string} owner */
  function ownerEntries(owner) {
    const entries = owners.get(owner);
    if (entries) {
      owners.delete(owner);
      owners.set(owner, entries);
    }
    return entries;
  }

  return {
    /** @param {string} owner @param {string} key */
    get(owner, key) {
      return ownerEntries(owner)?.get(key);
    },
    /** @param {string} owner @param {string} key @param {MaskedReadOutcome} verdict */
    set(owner, key, verdict) {
      let entries = ownerEntries(owner);
      if (!entries) {
        if (owners.size === REGROUP_MASK_OWNERS) owners.delete(owners.keys().next().value ?? "");
        owners.set(owner, entries = new Map());
      }
      if (!entries.has(key) && entries.size === REGROUP_MASK_ENTRIES) entries.delete(entries.keys().next().value ?? "");
      entries.set(key, verdict);
    },
  };
}

/** @typedef {(key: string, content: string, compare: () => boolean, readOnly: boolean) => boolean} LegacyPassageVerdict */
/** @typedef {ReturnType<typeof createRegroupMaskCache> & {
 * miss?: () => never, legacyPassage?: (key: string, content: string, compare: () => boolean) => boolean,
 * }} RegroupMaskCache */

const maskMisses = new WeakSet();

/** @param {unknown} error */
export function isRegroupMaskMiss(error) {
  return !!error && typeof error === "object" && maskMisses.has(error);
}

/** @returns {never} */
function miss() {
  const error = new CoreError("topic_index_moved");
  maskMisses.add(error);
  throw error;
}

/** Keep a complete refresh for the duration of a core validation. Direct callers
 * have the bounded store cache and can issue their own read-only refresh. */
export function createRegroupMaskReads() {
  const retained = createRegroupMaskCache();
  /** @type {WeakMap<Tx, { cache: RegroupMaskCache, legacyPassage: LegacyPassageVerdict }>} */
  const prepared = new WeakMap();

  return {
    /** @param {Tx} tx @returns {RegroupMaskCache} */
    forTransaction(tx) {
      const batch = prepared.get(tx);
      const cache = batch?.cache ?? retained;
      const legacyPassage = batch && ((/** @type {string} */ key, /** @type {string} */ content, /** @type {() => boolean} */ compare) =>
        batch.legacyPassage(key, content, compare, tx.readOnly));
      return tx.readOnly ? { ...cache, legacyPassage, get: () => undefined } : {
        ...cache,
        legacyPassage,
        get(owner, key) { return cache.get(owner, key) ?? miss(); },
        miss,
      };
    },
    /** @param {Tx["owner"]} owner @returns {RegroupMaskPreparation} */
    prepare(owner) {
      /** @type {Map<string, MaskedReadOutcome> | undefined} */
      let verdicts;
      let open = true;
      /** @type {Map<string, Map<string, boolean>>} */
      const passages = new Map();
      /** @type {LegacyPassageVerdict} */
      function legacyPassage(key, content, compare, readOnly) {
        let entries = passages.get(key);
        const prior = entries?.get(content);
        if (prior !== undefined) return prior;
        if (!readOnly) return miss();
        const verdict = compare();
        if (open) {
          if (!entries) passages.set(key, entries = new Map());
          entries.set(content, verdict);
        }
        return verdict;
      }
      function clear() {
        verdicts = undefined;
        passages.clear();
      }
      /** @type {RegroupMaskCache} */
      const cache = {
        get: (requestedOwner, key) => requestedOwner === owner ? verdicts?.get(key) : undefined,
        set(requestedOwner, key, verdict) {
          if (open && requestedOwner === owner) (verdicts ??= new Map()).set(key, verdict);
        },
      };
      return {
        isMiss: isRegroupMaskMiss,
        clear,
        close() {
          open = false;
          clear();
        },
        async run(tx, work) {
          if (tx.owner !== owner) throw new CoreError("internal_error");
          prepared.set(tx, { cache, legacyPassage });
          try { return await work(); }
          finally { prepared.delete(tx); }
        },
      };
    },
  };
}

/** @param {RegroupMaskCache} cache @param {string} owner @param {string} key
 * @param {() => Promise<MaskedReadOutcome>} compare */
export async function cachedMaskVerdict(cache, owner, key, compare) {
  const prior = cache.get(owner, key);
  if (prior !== undefined) return prior;
  const verdict = await compare();
  cache.set(owner, key, verdict);
  return verdict;
}

/** @type {WeakMap<CryptoKey, Promise<string>>} */
const keyProofs = new WeakMap();
const keyChallenge = encoder.encode("cairn-regroup-masked-verdict-key");

/** Bind the ordered ring to the actual HMAC keys, even when a provider reloads a key object.
 * @param {readonly import("../../core/src/index.mjs").FingerprintKey[]} keys */
export async function maskKeyRingDigest(keys) {
  const proofs = await Promise.all(keys.map(({ id, signingKey }) => {
    let proof = keyProofs.get(signingKey);
    if (!proof) {
      proof = crypto.subtle.sign("HMAC", signingKey, keyChallenge).then(bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join(""));
      keyProofs.set(signingKey, proof);
      proof.catch(() => keyProofs.delete(signingKey));
    }
    return proof.then(digest => [id, digest]);
  }));
  return maskDigest(proofs);
}
