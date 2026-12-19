import { hasMaskEvidence, readTimeMaskedPassageWithholding, readTimeMaskedTextWithholding } from "../../core/src/routing/index.mjs";
import { ownerKey, sha256 } from "./storage-values.mjs";

/** @import { StoredFact } from "@cairn-ink/core" */
/** @import { Scope, TopicRegroupSnapshot, Tx } from "@cairn-ink/core/ports" */
/** @import { RegroupMaskPreparation } from "../../core/src/topics/regroup.d.mts" */
/** @import { MaskedReadOutcome } from "@cairn-ink/core/routing" */
/** @typedef {(maskRead?: object) => Promise<MaskedReadOutcome>} MaskCheck */
/** @typedef {(scope: Scope, facts: readonly StoredFact[], content: string, allPassageOrigins?: boolean, evidence?: readonly unknown[], unavailable?: true) => boolean} MaskRead */

// Leave room for multiple facts and sources per topic while bounding owner retention.
export const REGROUP_MASK_OWNERS = 16;
export const REGROUP_MASK_ENTRIES = 16_384;

/** @param {unknown} value */
export function maskDigest(value) {
  return sha256(JSON.stringify(value, (_, part) => typeof part === "bigint" ? part.toString() : part));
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

/** @typedef {Map<string, boolean>} ReceiptTextVerdicts */
/** @typedef {{ snapshot: TopicRegroupSnapshot, protectedIslands: Set<string>, protectedMembers: Set<string> }} RegroupProjection */
/** @typedef {{ scope: Scope, version: string, projection: RegroupProjection }} PreparedProjection */

/** Prepare exact receipt text verdicts alongside the masked verdicts.
 * @param {ReceiptTextVerdicts} verdicts @param {() => boolean} isOpen @param {() => never} [miss] */
function receiptTextChecks(verdicts, isOpen, miss) {
  /** @type {WeakMap<readonly StoredFact[], string>} */
  const factKeys = new WeakMap();
  /** @type {WeakMap<ReadonlySet<string>, string>} */
  const legacyKeys = new WeakMap();

  /** @param {readonly StoredFact[]} facts */
  function factKey(facts) {
    let key = factKeys.get(facts);
    if (key === undefined) factKeys.set(facts, key = maskDigest(facts));
    return key;
  }

  /** @param {string} key @param {() => boolean} compare */
  function verdict(key, compare) {
    const found = verdicts.get(key);
    if (found !== undefined) return found;
    if (miss) return miss();
    const result = compare();
    if (isOpen()) verdicts.set(key, result);
    return result;
  }

  return {
    /** @param {readonly StoredFact[]} facts @param {ReadonlySet<string>} legacy
     * @param {string} content @param {string | undefined} retirement @param {() => boolean} compare */
    excerpt(facts, legacy, content, retirement, compare) {
      let legacyKey = legacyKeys.get(legacy);
      if (legacyKey === undefined) legacyKeys.set(legacy, legacyKey = maskDigest([...legacy].sort()));
      return verdict(maskDigest(["excerpt", factKey(facts), legacyKey, retirement, content]), compare);
    },
    /** @param {Scope} scope @param {readonly StoredFact[]} facts @param {string} sessionKeyHash
     * @param {import("./raw-rows.mjs").RawRow} row @param {() => boolean} compare */
    raw(scope, facts, sessionKeyHash, { client, message: { id, content, occurredAtMs } }, compare) {
      const key = maskDigest(["raw", scope.owner, scope.namespace, factKey(facts), sessionKeyHash, client, id, occurredAtMs, content]);
      return verdict(key, compare);
    },
  };
}

/** @typedef {ReturnType<typeof receiptTextChecks>} RegroupReceiptTextChecks */
/** @typedef {ReturnType<typeof createRegroupMaskCache> & { receiptText?: RegroupReceiptTextChecks }} RegroupMaskCache */

/** @param {() => never} miss @param {(error: unknown) => boolean} isMiss
 * Keep a complete refresh for the duration of a core validation. Direct callers
 * have the bounded store cache and can issue their own read-only refresh. */
export function createRegroupMaskReads(miss, isMiss) {
  const retained = createRegroupMaskCache();
  /** @type {WeakMap<Tx, { cache: RegroupMaskCache, receiptText: ReceiptTextVerdicts, isOpen: () => boolean,
   * projection?: PreparedProjection }>} */
  const prepared = new WeakMap();

  return {
    /** @param {Tx} tx @returns {RegroupMaskCache} */
    forTransaction(tx) {
      const batch = prepared.get(tx);
      const cache = batch?.cache ?? retained;
      const receiptText = batch && receiptTextChecks(batch.receiptText, batch.isOpen, tx.readOnly ? undefined : miss);
      return tx.readOnly ? { ...cache, receiptText, get: () => undefined } : {
        ...cache,
        receiptText,
        get(owner, key) { return cache.get(owner, key) ?? miss(); },
      };
    },
    /** @param {Tx} tx */
    projection(tx) {
      return prepared.get(tx)?.projection;
    },
    /** @param {Tx} tx @param {PreparedProjection} projection */
    saveProjection(tx, projection) {
      const batch = prepared.get(tx);
      if (batch?.isOpen()) batch.projection = projection;
    },
    /** @param {Tx["owner"]} owner @returns {RegroupMaskPreparation} */
    prepare(owner) {
      /** @type {Map<string, MaskedReadOutcome> | undefined} */
      let verdicts;
      /** @type {ReceiptTextVerdicts} */
      const receiptText = new Map();
      let open = true;
      function clear() {
        verdicts = undefined;
        receiptText.clear();
        batch.projection = undefined;
      }
      /** @type {RegroupMaskCache} */
      const cache = {
        get: (requestedOwner, key) => requestedOwner === owner ? verdicts?.get(key) : undefined,
        set(requestedOwner, key, verdict) {
          if (open && requestedOwner === owner) (verdicts ??= new Map()).set(key, verdict);
        },
      };
      const batch = { cache, receiptText, isOpen: () => open, projection: /** @type {PreparedProjection | undefined} */ (undefined) };
      return {
        isMiss,
        clear,
        close() {
          open = false;
          clear();
        },
        async run(tx, work) {
          if (tx.owner !== owner) return miss();
          prepared.set(tx, batch);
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
  // A prepared comparison itself closes over the results. A shared source
  // check must not keep a completed card's comparison alive.
  const standalone = {};
  /** @type {WeakMap<object, ReturnType<typeof readTimeMaskedTextWithholding>>} */
  const readers = new WeakMap();
  /** @type {ReturnType<typeof readTimeMaskedPassageWithholding> | undefined} */
  let keylessPassage;

  /** @param {string} content @param {object} [maskRead] @returns {Promise<MaskedReadOutcome>} */
  return async (content, maskRead = standalone) => {
    try {
      let reader = readers.get(maskRead);
      if (!reader) {
        reader = readTimeMaskedTextWithholding(scope, textFacts, keyless,
          { allOrigins: true, legacyPassages: false, shareSpellings: true, reuseMasks: true, maskRead });
        readers.set(maskRead, reader);
      }
      const text = await reader;
      const texts = [content];
      const { outcome, plan, memo } = await text.detailed(texts);
      if (outcome !== "clear") return outcome;
      const passage = plan
        ? readTimeMaskedPassageWithholding(scope, textFacts, { fingerprintKey: null, plan, allOrigins: allPassageOrigins })
        : (keylessPassage ??= readTimeMaskedPassageWithholding(scope, textFacts, { allOrigins: allPassageOrigins }));
      return passage.detailed(texts, memo);
    } catch {
      return "unavailable";
    }
  };
}

export function createMaskReaders() {
  // One token for the projection, including retries and distinct fact arrays.
  const maskRead = {};
  /** @type {WeakMap<readonly StoredFact[], Map<string, ReturnType<typeof maskedTextReader>>>} */
  const prepared = new WeakMap();
  /** @param {Scope} scope @param {readonly StoredFact[]} facts @param {boolean} allOrigins */
  return (scope, facts, allOrigins) => {
    let readers = prepared.get(facts);
    if (!readers) prepared.set(facts, readers = new Map());
    const key = JSON.stringify([scope.owner, scope.namespace, allOrigins]);
    if (!readers.has(key)) {
      const read = maskedTextReader(scope, facts, allOrigins);
      readers.set(key, read && ((content, token = maskRead) => read(content, token)));
    }
    return readers.get(key);
  };
}

/** @param {readonly MaskCheck[]} checks @param {object} [maskRead]
 * @returns {Promise<MaskedReadOutcome>} */
export async function maskedOutcome(checks, maskRead) {
  for (const check of checks) {
    const outcome = await check(maskRead);
    if (outcome !== "clear") return outcome;
  }
  return "clear";
}

/** Prepare a fact digest once for each selected fact array in this SQL projection. */
export function createReceiptMaskKey() {
  /** @type {WeakMap<readonly StoredFact[], string>} */
  const digests = new WeakMap();
  /** @type {(...args: Parameters<MaskRead>) => string} */
  return (scope, facts, content, allOrigins = false, evidence) => {
    let factKey = digests.get(facts);
    if (factKey === undefined) digests.set(facts, factKey = maskDigest(facts));
    return maskDigest(["receipt", scope.namespace, allOrigins, factKey, evidence, maskDigest(content)]);
  };
}

/** Collect comparisons in the synchronous SQL scope and run them only after it closes.
 * @param {MaskCheck[]} checks @param {ReturnType<typeof createMaskReaders>} readers
 * @param {RegroupMaskCache} [cache] @param {ReturnType<typeof createReceiptMaskKey>} [keyFor]
 * @returns {MaskRead}
 */
export function collectMaskedReads(checks, readers, cache, keyFor) {
  return (scope, facts, content, allOrigins = false, evidence, unavailable) => {
    // A synchronous rejection here would turn an outage into an original
    // source denial. Preserve its disposition for the placement writer.
    if (unavailable) {
      checks.push(async () => "unavailable");
      return false;
    }
    const read = readers(scope, facts, allOrigins);
    if (read) {
      const key = keyFor?.(scope, facts, content, allOrigins, evidence);
      checks.push(cache && key
        ? token => cachedMaskVerdict(cache, scope.owner, key, () => read(content, token))
        : token => read(content, token));
    }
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
 * @template T @param {(masked: MaskRead, takeChecks: () => () => Promise<boolean>) => Promise<T>} project
 * @param {RegroupMaskCache} [cache] @returns {Promise<T>}
 */
export async function readMaskedProjection(project, cache) {
  const readers = createMaskReaders();
  // Reopening a synchronous port can produce a fresh array for the same
  // facts. Intern those arrays only for this projection and snapshot.
  /** @type {Map<string, readonly StoredFact[]>} */
  const groups = new Map();
  /** @type {WeakMap<readonly StoredFact[], readonly StoredFact[]>} */
  const interned = new WeakMap();
  // A prepared reader already binds owner, namespace, the complete fact
  // group and origin policy. Reuse that identity for plain comparisons.
  /** @type {Map<Function, number>} */
  const identities = new Map();
  const keyFor = cache && createReceiptMaskKey();
  /** @type {Map<string, boolean>} */
  const resolved = new Map();
  /** @type {Map<string, MaskCheck>} */
  const pending = new Map();
  /** @type {MaskRead} */
  const masked = (scope, facts, content, allOrigins = false, evidence, unavailable) => {
    // Boolean projections can withhold immediately without caching the outage.
    if (unavailable) return true;
    let group = interned.get(facts);
    if (!group) {
      const cohort = maskDigest(facts);
      group = groups.get(cohort) ?? facts;
      groups.set(cohort, group);
      interned.set(facts, group);
    }
    const read = readers(scope, group, allOrigins);
    if (!read) return false;
    const factKey = keyFor?.(scope, facts, content, allOrigins, evidence);
    if (cache && factKey) {
      const prior = cache.get(scope.owner, factKey);
      if (prior !== undefined) return prior !== "clear";
    }
    if (!identities.has(read)) identities.set(read, identities.size);
    const key = factKey ? JSON.stringify([scope.owner, factKey]) : identities.get(read) + ":" + content;
    if (resolved.has(key)) return resolved.get(key) === true;
    if (!pending.has(key)) pending.set(key, async () => {
      const verdict = await read(content);
      if (cache && factKey) cache.set(scope.owner, factKey, verdict);
      return verdict;
    });
    return false;
  };
  // A forward-only scan can detach one row's checks before advancing.
  // The returned function runs after the port has released the connection.
  function takeChecks() {
    const checks = [...pending];
    pending.clear();
    return async () => {
      for (const [key, check] of checks) {
        if (!resolved.has(key)) resolved.set(key, await check() !== "clear");
        if (resolved.get(key)) return false;
      }
      return true;
    };
  }
  while (true) {
    const result = await project(masked, takeChecks);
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
    // Only this invocation owns the checks and their shared read token.
    const outcome = await (result ??= maskedOutcome(checks.splice(0), {}));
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
