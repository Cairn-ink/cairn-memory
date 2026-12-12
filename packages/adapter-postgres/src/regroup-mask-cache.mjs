import { CoreError } from "../../core/src/errors.mjs";
import { StreamingSha256 } from "../../core/src/privacy/streaming-sha256.mjs";

/** @import { MaskedReadOutcome } from "../../core/src/routing/index.mjs" */
/** @import { FingerprintKey, StoredFact, Tx } from "../../core/src/index.mjs" */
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
 * context?: (facts: readonly StoredFact[], ring: string | null | undefined) => void,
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
  /** @type {WeakMap<Tx, RegroupMaskCache>} */
  const prepared = new WeakMap();

  return {
    /** @param {Tx} tx @returns {RegroupMaskCache} */
    forTransaction(tx) {
      const cache = prepared.get(tx) ?? retained;
      return tx.readOnly ? { ...cache, get: () => undefined } : {
        ...cache,
        get(owner, key) { return cache.get(owner, key) ?? miss(); },
        miss,
      };
    },
    /** @param {Tx["owner"]} owner @returns {RegroupMaskPreparation} */
    prepare(owner) {
      /** @type {Map<string, MaskedReadOutcome> | undefined} */
      let verdicts;
      /** @type {string | undefined} */
      let contextDigest;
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
        contextDigest = undefined;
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
          prepared.set(tx, {
            ...cache,
            legacyPassage: (key, content, compare) => legacyPassage(key, content, compare, tx.readOnly),
            // ring: the key-ring digest, null when no fact masks text, undefined when the keys could not load.
            context(facts, ring) {
              const digest = ring === undefined ? undefined : maskDigest([facts, ring]);
              if (tx.readOnly) {
                if (open) contextDigest = digest;
              } else if (digest === undefined || digest !== contextDigest) miss();
            },
          });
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
 * @param {readonly FingerprintKey[]} keys */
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

/** The early check and every receipt verdict in one snapshot use the same loaded keys.
 * @param {() => readonly FingerprintKey[] | Promise<readonly FingerprintKey[]>} loadKeys */
export function regroupMaskKeys(loadKeys) {
  /** @type {Promise<readonly FingerprintKey[]> | undefined} */
  let keys;
  /** @type {Promise<string | undefined> | undefined} */
  let ring;
  function load() {
    return keys ??= Promise.resolve().then(loadKeys).then(keys => keys.map(({ id, signingKey }) => ({ id, signingKey })));
  }
  return { load, digest: () => ring ??= load().then(maskKeyRingDigest).catch(() => undefined) };
}
