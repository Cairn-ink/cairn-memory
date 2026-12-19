import { readMaskedProjection, resolveMaskedRows } from "./masked-read.mjs";
import { compareSortKey, compareUtf8, CoreError, createBM25, rankScores, scoreBM25, termFrequencies, tokenizeT1 } from "@cairn-ink/core";
import { addressReceipt } from "./context-raw-read.mjs";
import { readMemoConnection } from "./read-memo.mjs";
import { keepBest } from "./keep-best.mjs";
import { contextDeadline } from "./context-read-state.mjs";
import { receiptProjector, visibleReceipts } from "./inspect.mjs";
import { decodeEntry, decodeJson, LIVE_SCOPE, MEMORY_COLUMNS, readEntry, receiptSourceAddresses } from "./memory-rows.mjs";
import { compareNamespaces, compareStrings, createSnapshotToken, validateSnapshotToken, vectorCacheEpoch } from "./retrieval-snapshot.mjs";
import { invalidInput, ownerKey, scopeKey } from "./storage-values.mjs";
import { scopedSuppression } from "./suppressions.mjs";
import { scheduleVectorWarmup } from "./uow.mjs";

export { keepBest };

/** @import { CallOptions, ContextReadStore, HydratedItem, ItemRef, MemoryRow, Namespace, RetrievalScope, Role, StorageAdapter, UnitOfWork, VectorCandidates, VectorRow } from "@cairn-ink/core/ports" */
/** @import { ReceiptReadSafety } from "./inspect.mjs" */
/** @import { Entry } from "./memory-rows.mjs" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @typedef {Pick<MemoryRow, "id" | "updatedAtUs"> & {scope: { namespace: Namespace }}} RecentKey */
/** @typedef {Omit<VectorRow, "updatedAtUs"> & {revision: number, updatedAtUs?: bigint}} VectorCandidate */
/** @typedef {{ epoch: bigint, status: "building" | "ready" | "oversize", cursor: string[] | null,
 * markedOwners: Set<string>, scopes: Map<string, Map<string, number>>, models: Map<string, number>, keyUnits: number, entries: number,
 * revisions: Float64Array, modelIds: Uint32Array, inverseNorms: Float64Array,
 * offsets: Uint32Array, lengths: Uint32Array, segments: Uint32Array,
 * slabs: Uint8Array[], allocated: number, used: number }} CacheGeneration */

const decoder = new TextDecoder("utf-8", { fatal: true });
const typedArrayPrototype = Object.getPrototypeOf(Float32Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)?.get;
const maxSqlInteger = 9223372036854775807n;
const vectorPoolSize = 400;
const vectorReadMs = 800;
const recentBudget = 1024;
const recentBatch = 128;
const warmBatchSize = 128;
const warmSliceMs = 8;
const slabSize = 512 * 1024;
const maxVectorBytes = 48 * 1024 * 1024;
const maxCacheEntries = 40_000;
const maxKeyUnits = 2 * 1024 * 1024;
const smallCommitRows = 16;
const smallCommitBytes = 128 * 1024;
const vectorJsonColumns = "body -> '$.embedding.model' AS model, CAST(body -> '$.embedding.vector' AS BLOB) AS coordinates";

const incompleteVector = () => ({ rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });

/** @param {number} eligible @param {number} embedded @param {number} depth */
function vectorCoverage(eligible, embedded, depth) {
  return { eligible, embedded, complete: embedded === eligible && Math.min(depth, embedded) <= vectorPoolSize };
}

/** @param {CacheGeneration} generation @param {number} slot
 * @param {number | undefined} modelId @param {number} dimensions */
function matchesVectorTarget(generation, slot, modelId, dimensions) {
  return generation.modelIds[slot] === modelId && generation.lengths[slot] === dimensions;
}

/** @param {Connection} db @param {RetrievalScope} selection @param {CacheGeneration} generation
 * @param {() => boolean} stopped
 * @param {(id: string, namespace: Namespace, slot: number) => boolean | void} consider */
function scanVectorSlots(db, selection, generation, stopped, consider) {
  const clients = selection.clients === undefined ? null : new Set(selection.clients);
  if (clients?.size === 0) return true;
  const { sinceMs, untilMs } = selection.window ?? {};
  // JSON text preserves client strings containing NUL or escaped surrogates.
  const clientColumn = clients ? ", body -> '$.source.client' AS client" : "";
  const metadata = clients || sinceMs !== undefined || untilMs !== undefined
    ? db.prepare(`SELECT id, revision, created_at_ms${clientColumn}
        FROM cairn_memories WHERE ${LIVE_SCOPE} AND historical = 0`)
    : null;
  let examined = 0;
  for (const namespace of selection.namespaces) {
    if (stopped()) return false;
    if (namespace === "") continue;
    const keys = scopeKey({ owner: selection.owner, namespace });
    const entries = generation.scopes.get(JSON.stringify(keys));
    if (!entries) continue;
    // The epoch certifies that these eligible keys still match this
    // transaction. A filter additionally needs canonical row metadata.
    if (!metadata) {
      for (const [id, slot] of entries) {
        if ((++examined % 32 === 0 && stopped()) || consider(id, namespace, slot) === false) return false;
      }
      continue;
    }
    for (const record of metadata.iterate(...keys)) {
      if (++examined % 32 === 0 && stopped()) return false;
      const createdAtMs = Number(record.created_at_ms);
      if ((sinceMs !== undefined && createdAtMs < sinceMs) || (untilMs !== undefined && createdAtMs >= untilMs) ||
          (clients && (typeof record.client !== "string" || !clients.has(decodeJson(record.client))))) continue;
      const id = String(record.id);
      const slot = entries.get(id);
      if (slot === undefined) continue;
      if (generation.revisions[slot] !== record.revision || consider(id, namespace, slot) === false) return false;
    }
  }
  return true;
}

/** @template T @param {readonly T[]} values @returns {T[]} */
function copyArray(values) {
  if (!Array.isArray(values)) invalidInput();
  const result = [];
  const length = values.length;
  for (let index = 0; index < length; index++) {
    const slot = Object.getOwnPropertyDescriptor(values, index);
    if (!slot || !Object.hasOwn(slot, "value")) invalidInput();
    result.push(slot.value);
  }
  return result;
}

/** @param {unknown} namespace @returns {namespace is Namespace} */
function validNamespace(namespace) {
  return namespace === null || typeof namespace === "string";
}

/** @param {unknown} value */
function validBound(value) {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

/** @param {string} owner @param {RetrievalScope} scope @returns {RetrievalScope} */
export function readSet(owner, { namespaces, clients, window }) {
  const namespaceList = copyArray(namespaces);
  if (!namespaceList.length || new Set(namespaceList).size !== namespaceList.length ||
      !namespaceList.every(validNamespace)) invalidInput();
  const clientList = clients === undefined ? undefined : copyArray(clients);
  if (clientList?.some(client => typeof client !== "string")) invalidInput();
  const selection = { owner: ownerKey(owner), namespaces: namespaceList, clients: clientList };
  if (window === undefined) return selection;
  if (!window || typeof window !== "object" || Array.isArray(window)) invalidInput();
  const { sinceMs, untilMs } = window;
  if (!validBound(sinceMs) || !validBound(untilMs) ||
      (sinceMs !== undefined && untilMs !== undefined && sinceMs >= untilMs)) invalidInput();
  return { ...selection, window: { sinceMs, untilMs } };
}

/** @param {RetrievalScope} selection @param {MemoryRow} row */
function matchesFilters({ clients, window }, { source, createdAtMs }) {
  const { sinceMs, untilMs } = window ?? {};
  return (sinceMs === undefined || createdAtMs >= sinceMs) &&
    (untilMs === undefined || createdAtMs < untilMs) &&
    (clients === undefined || (source.client !== null && clients.includes(source.client)));
}

/** @param {MemoryRow} row @returns {ItemRef} */
function memoryRef({ id, scope: { namespace } }) {
  return { type: "memory", id, namespace };
}

/** @param {RecentKey} row */
function encodeRecent({ id, updatedAtUs, scope: { namespace } }) {
  return Buffer.from(JSON.stringify([updatedAtUs.toString(), id, namespace])).toString("base64url");
}

/** @param {string} token @returns {RecentKey} */
function decodeRecent(token) {
  try {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]+$/u.test(token)) throw new CoreError("invalid_cursor");
    const values = JSON.parse(decoder.decode(Buffer.from(token, "base64url")));
    if (!Array.isArray(values) || values.length !== 3) throw new CoreError("invalid_cursor");
    const [time, id, namespace] = values;
    if (typeof time !== "string" || !/^(0|[1-9][0-9]*)$/u.test(time) ||
        typeof id !== "string" || !id || !validNamespace(namespace)) throw new CoreError("invalid_cursor");
    const key = { id, updatedAtUs: BigInt(time), scope: { namespace } };
    if (encodeRecent(key) !== token) throw new CoreError("invalid_cursor");
    return key;
  } catch {
    throw new CoreError("invalid_cursor");
  }
}

/** @param {RecentKey} a @param {RecentKey} b */
function recentOrder(a, b) {
  return compareSortKey(b.updatedAtUs, a.updatedAtUs) || compareUtf8(b.id, a.id) ||
    compareNamespaces(a.scope.namespace, b.scope.namespace) || compareStrings(a.id, b.id);
}

/** @param {number} limit */
export function validateLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) invalidInput();
}

/** @template {{ ref: ItemRef, text: string }} T
 * @param {T[]} documents @param {string[]} terms @param {number} depth
 */
export function rankLexical(documents, terms, depth) {
  const index = createBM25(documents);
  const scored = [];
  for (const { text, ...candidate } of documents) {
    const score = scoreBM25(terms, termFrequencies(text), index);
    if (score !== null) scored.push({ ...candidate, score });
  }
  return rankScores(scored).slice(0, depth);
}

/** @param {ArrayLike<number>} vector */
function vectorScale(vector) {
  let scale = 0;
  for (let index = 0; index < vector.length; index++) {
    const value = vector[index];
    if (!Number.isFinite(value)) return NaN;
    scale = Math.max(scale, Math.abs(value));
  }
  return scale;
}

/** @param {number[]} query @param {number} queryNorm @param {ArrayLike<number>} vector */
function cosineDistance(query, queryNorm, vector) {
  const scale = vectorScale(vector);
  if (!scale) return undefined;
  let dot = 0;
  let norm = 0;
  for (let index = 0; index < query.length; index++) {
    const value = vector[index] / scale;
    dot += query[index] * value;
    norm += value * value;
  }
  return 1 - Math.max(-1, Math.min(1, dot / Math.sqrt(queryNorm * norm)));
}

/** @param {import("node:sqlite").SQLOutputValue} raw */
function releaseProjection(raw) {
  // SQLite returns a fresh BLOB for each projection. Drop its backing store
  // once the decoded coordinates no longer depend on it.
  if (raw instanceof Uint8Array && raw.buffer instanceof ArrayBuffer) {
    const buffer = /** @type {ArrayBuffer & {transfer?(byteLength: number): ArrayBuffer}} */ (raw.buffer);
    buffer.transfer?.(0);
  }
}

/** @param {import("node:sqlite").SQLOutputValue} raw @param {Float64Array} scratch @param {boolean} [exact] */
function decodeCoordinates(raw, scratch, exact = false) {
  try {
    return decodeCoordinateBytes(raw, scratch, exact);
  } finally {
    releaseProjection(raw);
  }
}

/**
 * Decode the numeric JSON projected by SQLite into reusable float storage.
 * Exact scoring uses integer division for short decimals and the standard
 * JSON decoder for longer numbers or scientific notation. Quantization can
 * truncate the mantissa after fifteen digits.
 * @param {import("node:sqlite").SQLOutputValue} raw @param {Float64Array} scratch
 * @param {boolean} exact
 * @returns {number[] | Float64Array | null}
 */
function decodeCoordinateBytes(raw, scratch, exact) {
  if (!(raw instanceof Uint8Array) || raw.length < 2 || raw[0] !== 91 || raw.at(-1) !== 93) return null;
  let size = 0;
  let start = 1;
  while (start < raw.length - 1) {
    if (size === scratch.length) return JSON.parse(decoder.decode(raw));
    const comma = raw.indexOf(44, start);
    const end = comma >= 0 ? comma : raw.length - 1;
    const negative = raw[start] === 45;
    let cursor = start + Number(negative);
    let mantissa = 0, digits = 0, exponent = 0, fraction = false;
    for (; cursor < end; cursor++) {
      const byte = raw[cursor];
      if (byte >= 48 && byte <= 57) {
        if (fraction) exponent--;
        if (digits || byte !== 48) {
          if (digits < 15) mantissa = mantissa * 10 + byte - 48;
          else exponent++;
          digits++;
        }
      } else if (byte === 46 && !fraction) fraction = true;
      else break;
    }
    if (exact && (cursor !== end || digits > 15 || exponent < -15)) return JSON.parse(decoder.decode(raw));
    const signed = negative ? -mantissa : mantissa;
    const value = exact ? signed / 10 ** -exponent : cursor === end && exponent > -300 && exponent < 290
      ? signed * 10 ** exponent : Number(decoder.decode(raw.subarray(start, end)));
    if (!Number.isFinite(value)) return null;
    scratch[size++] = value;
    start = end + 1;
  }
  return scratch.subarray(0, size);
}

/** @param {CacheGeneration} cache @param {number} slot @param {string} model
 * @param {ArrayLike<number> | null} vector
 */
function quantize(cache, slot, model, vector) {
  if (!vector?.length || typeof model !== "string" || !model) return true;
  const scale = vectorScale(vector);
  if (!scale || !Number.isFinite(scale)) return true;
  let modelId = cache.models.get(model);
  if (modelId === undefined) {
    cache.keyUnits += model.length;
    if (cache.keyUnits > maxKeyUnits) return false;
    cache.models.set(model, modelId = cache.models.size + 1);
  }
  let bytes = cache.slabs.at(-1);
  if (!bytes || cache.used + vector.length > bytes.length) {
    const size = Math.max(cache.revisions.length <= smallCommitRows ? 8192 : slabSize, vector.length);
    if (cache.allocated + size > maxVectorBytes) return false;
    bytes = new Uint8Array(size);
    cache.slabs.push(bytes);
    cache.allocated += size;
    cache.used = 0;
  }
  const offset = cache.used;
  let norm = 0;
  for (let index = 0; index < vector.length; index++) {
    const value = Math.round(vector[index] / scale * 127);
    // Biased int8 values, packed into shared byte arrays. The per-vector
    // quantization scale cancels when computing cosine similarity.
    bytes[offset + index] = value + 128;
    norm += value * value;
  }
  cache.used += vector.length;
  cache.modelIds[slot] = modelId;
  cache.inverseNorms[slot] = 1 / Math.sqrt(norm);
  cache.offsets[slot] = offset;
  cache.lengths[slot] = vector.length;
  cache.segments[slot] = cache.slabs.length - 1;
  return true;
}

/** @param {number[]} query @param {number} inverseNorm @param {CacheGeneration} cache @param {number} slot */
function approximateDistance(query, inverseNorm, cache, slot) {
  const bytes = cache.slabs[cache.segments[slot]];
  const offset = cache.offsets[slot];
  let dot = 0;
  for (let index = 0; index < query.length; index++) dot += query[index] * (bytes[offset + index] - 128);
  return 1 - Math.max(-1, Math.min(1, dot * inverseNorm * cache.inverseNorms[slot]));
}

/** @param {bigint} epoch @param {number} [capacity] @returns {CacheGeneration} */
function emptyGeneration(epoch, capacity = maxCacheEntries) {
  return {
    epoch, status: "building", cursor: null, markedOwners: new Set(), scopes: new Map(), models: new Map(), keyUnits: 0, entries: 0,
    revisions: new Float64Array(capacity), modelIds: new Uint32Array(capacity),
    inverseNorms: new Float64Array(capacity), offsets: new Uint32Array(capacity),
    lengths: new Uint32Array(capacity), segments: new Uint32Array(capacity),
    slabs: [], allocated: 0, used: 0,
  };
}

/** @param {UnitOfWork} uow @param {Port} port @param {SessionHasher} hashSession @param {() => number} now */
export function createVectorCache(uow, port, hashSession, now) {
  const warmOwner = "vector-cache";
  const scratch = new Float64Array(2048);
  /** @type {CacheGeneration | undefined} */
  let generation;
  let latestEpoch = 0n;
  let startupFill = true;
  // A direct probe and vector lookup in the same snapshot share one try.
  const attempted = new WeakSet();
  let scheduled = false;
  let closed = false;

  /** @param {Connection} db @param {CacheGeneration} current @param {() => boolean} stopped */
  function fill(db, current, stopped) {
    const cursor = current.cursor;
    const rows = db.prepare(`SELECT owner_id, namespace_key, id, revision, ${vectorJsonColumns} FROM cairn_memories
      WHERE deleted = 0 AND historical = 0 ${cursor ? "AND (owner_id, namespace_key, id) > (?, ?, ?)" : ""}
      ORDER BY owner_id, namespace_key, id LIMIT ?`);
    let examined = 0;
    /** @type {ReturnType<typeof scopedSuppression> | undefined} */
    let policy;
    let currentKey = "";
    let currentOwner = "";
    let currentNamespaceKey = "";
    /** @type {MemoryRow["scope"]} */
    let scope = { owner: "", namespace: null };
    for (const record of rows.iterate(...(cursor ?? []), warmBatchSize)) {
      const owner = String(record.owner_id);
      const namespaceKey = String(record.namespace_key);
      const id = String(record.id);
      if (!policy || owner !== currentOwner || namespaceKey !== currentNamespaceKey) {
        currentOwner = owner;
        currentNamespaceKey = namespaceKey;
        currentKey = JSON.stringify([owner, namespaceKey]);
        scope = { owner, namespace: JSON.parse(namespaceKey) };
        policy = scopedSuppression(db, scope, hashSession);
        if (policy.ownerMarked) current.markedOwners.add(owner);
      }
      current.cursor = [owner, namespaceKey, id];
      examined++;
      const entry = policy.facts.length || policy.legacy.size ? readEntry(db, scope, id) : null;
      if (entry) releaseProjection(record.coordinates);
      if (!entry || !policy.hides(entry)) {
        const model = entry ? entry.row.embedding?.model : decodeJson(record.model);
        const vector = entry ? entry.row.embedding?.vector : decodeCoordinates(record.coordinates, scratch);
        let entries = current.scopes.get(currentKey);
        const slot = current.entries++;
        current.keyUnits += id.length + (entries ? 0 : currentKey.length);
        if (slot >= current.revisions.length || current.keyUnits > maxKeyUnits ||
            (model && vector && !quantize(current, slot, model, vector))) {
          current.status = "oversize";
          current.scopes.clear();
          current.models.clear();
          current.slabs.length = 0;
          return;
        }
        current.revisions[slot] = Number(record.revision);
        if (!entries) current.scopes.set(currentKey, entries = new Map());
        entries.set(id, slot);
      }
      if (stopped()) return;
    }
    if (examined < warmBatchSize) current.status = "ready";
  }

  /** @param {Connection} db */
  function generationFor(db) {
    const epoch = vectorCacheEpoch(db);
    // Keep the high-water mark even when a commit discarded the generation.
    if (epoch < latestEpoch) return;
    latestEpoch = epoch;
    if (generation?.epoch !== epoch) generation = emptyGeneration(epoch);
    return generation;
  }

  function schedule() {
    if (closed || scheduled) return;
    scheduled = true;
    scheduleVectorWarmup(() => { void step(); });
  }

  async function step() {
    /** @type {CacheGeneration | undefined} */
    let current;
    try {
      if (closed || (generation && generation.status !== "building")) return;
      await uow.run(warmOwner, { readOnly: true }, tx => port(tx, warmOwner, {}, db => {
        current = generationFor(db);
        if (current?.status === "building") {
          const stopAt = now() + warmSliceMs;
          fill(db, current, () => now() >= stopAt);
        }
      }));
    } catch {
      // A failed warm-up is incomplete. A later visibility change starts a new generation.
      if (generation === current) generation = undefined;
      return;
    } finally {
      scheduled = false;
    }
    if (!generation || generation.status === "building") schedule();
  }

  /** @param {bigint} epoch @param {CacheGeneration} [next] */
  function publishCommitted(epoch, next) {
    latestEpoch = epoch;
    startupFill = false;
    generation = next;
    if (!next) schedule();
  }

  /**
   * A small committed store can publish its new snapshot with the write. The
   * row and byte checks include evidence that the visibility predicate reads.
   * @param {Connection} db @param {bigint} epoch
   */
  function prepareCommit(db, epoch) {
    try {
      const footprint = db.prepare(`SELECT count(*) AS rows, COALESCE(SUM(bytes), 0) AS bytes FROM (
        SELECT length(CAST(body AS BLOB)) AS bytes FROM cairn_memories
        UNION ALL SELECT length(CAST(body AS BLOB)) FROM cairn_suppression_facts
        UNION ALL SELECT length(CAST(body AS BLOB)) FROM cairn_receipts
        UNION ALL SELECT length(CAST(fingerprint AS BLOB)) FROM cairn_legacy_denials
        LIMIT ?
      )`).get(smallCommitRows + 1);
      const count = Number(footprint?.rows);
      if (count <= smallCommitRows && Number(footprint?.bytes) <= smallCommitBytes) {
        const next = emptyGeneration(epoch, count);
        fill(db, next, () => false);
        if (next.status === "ready") return () => publishCommitted(epoch, next);
      }
    } catch {
      // A cache preparation failure leaves committed storage authoritative.
    }
    return () => publishCommitted(epoch);
  }

  return {
    start: schedule,
    prepareCommit,
    close() {
      closed = true;
      generation = undefined;
    },
    /** @param {Connection} db @param {boolean} readOnly */
    read(db, readOnly) {
      if (!generation || generation.status === "building") return undefined;
      const epoch = vectorCacheEpoch(db);
      if (epoch === generation.epoch && generation.status === "ready") return generation;
      // A later external commit requires a new generation. An older snapshot
      // or a transaction's own uncommitted writes cannot invalidate it.
      if (readOnly && epoch > generation.epoch) publishCommitted(epoch);
      return undefined;
    },
    /** @param {Connection} db @param {object} tx
     * @param {CallOptions & { priorFillCause?: "timeout" | "unavailable" }} options @param {() => number} monotonicMs */
    completeStartup(db, tx, options, monotonicMs) {
      /** @param {"timeout" | "unavailable"} reason */
      const incomplete = reason => {
        options.onDiagnostic?.({ version: 1, layer: "storage", stage: "memory_vector_fill", reason });
        return undefined;
      };
      // A ranking miss after preflight shares its outcome, never another allowance.
      if (options.priorFillCause) return incomplete(options.priorFillCause);
      if (!startupFill) return;
      if (closed || (generation && generation.status !== "building")) return incomplete("unavailable");
      if (attempted.has(tx)) return incomplete("timeout");
      attempted.add(tx);
      const started = monotonicMs();
      const allowance = Math.min(250, Math.max(0, (options.deadlineAtMs ?? Infinity) - started) / 3);
      const stopped = contextDeadline({ ...options, deadlineAtMs: started + allowance }, monotonicMs);
      if (stopped()) return incomplete("timeout");
      const current = generationFor(db);
      if (!current) return incomplete("unavailable");
      try {
        while (current.status === "building" && !stopped()) fill(db, current, stopped);
      } catch (error) {
        generation = undefined;
        incomplete("unavailable");
        throw error;
      }
      if (current.status === "building") return incomplete("timeout");
      startupFill = false;
      return current.status === "ready" ? current : incomplete("unavailable");
    },
  };
}

/** @param {Port} port @param {ReturnType<typeof createVectorCache> | undefined} cache
 * @param {() => number} monotonicMs @param {SessionHasher} hashSession @param {ReceiptReadSafety} receiptReadSafety
 * @returns {NonNullable<ContextReadStore["memoryVectorsStoredForTarget"]>} */
export function createMemoryVectorProbe(port, cache, monotonicMs, hashSession, receiptReadSafety) {
  return async (tx, { owner, namespaces }, options) => {
    if (!options?.target) throw new CoreError("invalid_input");
    const stopped = contextDeadline(options, monotonicMs);
    const { target: { model, dimensions }, depth } = options;
    if (!tx.readOnly || stopped()) return false;
    return readMaskedProjection(maskedRead => port(tx, owner, {}, db => {
      const selection = readSet(tx.owner, { owner, namespaces });
      validateLimit(depth);
      const generation = cache?.read(db, tx.readOnly) ?? cache?.completeStartup(db, tx, options, monotonicMs);
      const modelId = generation?.models.get(model);
      if (!generation || modelId === undefined) return false;
      let eligible = 0;
      const hidden = vectorFilter(db, owner, generation, hashSession, receiptReadSafety, maskedRead);
      const covered = scanVectorSlots(db, selection, generation, stopped, (id, namespace, slot) => {
        if (hidden?.(id, namespace)) return true;
        eligible++;
        return matchesVectorTarget(generation, slot, modelId, dimensions);
      });
      return covered && eligible > 0 && vectorCoverage(eligible, eligible, depth).complete && !stopped();
    }));
  };
}

// The cache holds original visibility only. Resolve source eligibility against
// live evidence before counting, truncating the pool or choosing a fallback.
/** @param {Connection} db @param {string} owner @param {CacheGeneration} generation
 * @param {SessionHasher} hashSession @param {ReceiptReadSafety} receiptReadSafety
 * @param {import("./masked-read.mjs").MaskRead} check */
function vectorFilter(db, owner, generation, hashSession, receiptReadSafety, check) {
  if (!generation.markedOwners.has(owner)) return;
  /** @type {Map<Namespace, ReturnType<typeof scopedSuppression>>} */
  const policies = new Map();
  return (/** @type {string} */ id, /** @type {Namespace} */ namespace) => {
    const scope = { owner, namespace };
    let policy = policies.get(namespace);
    if (!policy) {
      policies.set(namespace, policy = scopedSuppression(db, scope, hashSession));
      const entries = generation.scopes.get(JSON.stringify(scopeKey(scope)));
      if (entries) receiptReadSafety.primeDelivery(db, scope, policy, entries.keys());
    }
    return receiptReadSafety.deliveryHidden(db, scope, policy, id, check);
  };
}

/** @param {Connection} db @param {Entry} entry @param {ReturnType<typeof scopedSuppression>} policy
 * @param {SessionHasher} [lineageHash] @returns {HydratedItem} */
function hydrateRow(db, { row }, policy, lineageHash) {
  const receipts = receiptSourceAddresses(db, row.scope, row.id, lineageHash, policy.withholdsForgottenSource);
  let firstMs = null;
  let lastMs = null;
  for (const { occurredAtMs } of receipts) {
    if (occurredAtMs === null) continue;
    firstMs = firstMs === null ? occurredAtMs : Math.min(firstMs, occurredAtMs);
    lastMs = lastMs === null ? occurredAtMs : Math.max(lastMs, occurredAtMs);
  }
  return { ref: memoryRef(row), memory: row, receipts, sourceDates: { firstMs, lastMs } };
}

/** @param {Port} port @param {SessionHasher} hashSession @param {string} storeKey
 * @param {ReturnType<typeof import("./raw-read.mjs").createRawReads>["visibleRawRows"]} visibleRawRows
 * @param {ReturnType<typeof createVectorCache> | undefined} cache @param {() => number} now @param {() => number} monotonicMs
 * @param {ReceiptReadSafety} receiptReadSafety
 * @param {(tx: import("@cairn-ink/core/ports").Tx, scope: RetrievalScope, refs: readonly ItemRef[]) => Promise<ItemRef[]>} [visibleCardRefs]
 * @returns {Pick<StorageAdapter, "lexical" | "vector" | "fence" | "snapshot" | "hydrate" | "recent" | "receiptRoles">
 *   & { fence: import("../../core/src/ports/retrieval.d.ts").VisibilityFence }}
 */
export function createRetrievalPorts(port, hashSession, storeKey, visibleRawRows, cache, now, monotonicMs, receiptReadSafety, visibleCardRefs) {
  const stateToken = createSnapshotToken(storeKey);
  const memoryStateToken = createSnapshotToken(storeKey, true);

  /** @param {import("@cairn-ink/core/ports").Tx} tx @param {RetrievalScope} scope @param {readonly ItemRef[]} refs
   * @param {boolean} includeTime */
  function readStatements(tx, scope, refs, includeTime) {
    return readMaskedProjection(maskedRead => port(tx, scope?.owner, {}, db => {
      const selection = readSet(tx.owner, scope);
      const seen = new Set();
      /** @type {Map<number, { roles: Role[]; latestAtMs: number | null }>} */
      const result = new Map();
      for (const { entry: { row }, policy, position } of visibleRefs(db, selection, refs, false)) {
        const { id, scope: target } = row;
        const key = JSON.stringify([target.namespace, id]);
        if (seen.has(key)) continue;
        seen.add(key);
        const project = receiptProjector(db, target, policy, receiptReadSafety, maskedRead);
        const roles = new Set();
        /** @type {number | null} */
        let latestAtMs = null;
        /** @param {import("@cairn-ink/core/ports").Receipt} receipt */
        function addReceipt({ role, occurredAtMs }) {
          roles.add(role);
          if (includeTime && occurredAtMs !== null && Number.isFinite(occurredAtMs)) {
            latestAtMs = Math.max(latestAtMs ?? -Infinity, occurredAtMs);
          }
        }
        for (const { receipt } of visibleReceipts(db, target, id, project)) {
          addReceipt(receipt);
        }
        const addresses = db.prepare(`SELECT i.id, CAST(i.created_at_us AS TEXT) AS time, r.body, r.legacy_receipt_key
              FROM cairn_inspect_receipts i JOIN cairn_receipts r USING (owner_id, namespace_key, memory_id, ordinal)
              WHERE i.owner_id = ? AND i.namespace_key = ? AND i.memory_id = ? AND i.excerpt IS NULL`)
              .iterate(...scopeKey(target), id);
        for (const address of addresses) {
          const receipt = addressReceipt(db, target, id, policy, receiptReadSafety, address, undefined, undefined, maskedRead);
          if (receipt) addReceipt(receipt);
        }
        result.set(position, { roles: [...roles], latestAtMs });
      }
      return result;
    }));
  }

  /** @param {Connection} db @param {RetrievalScope} selection @param {RecentKey | null} after
   * @param {import("./masked-read.mjs").MaskRead} maskedRead
   * @param {number} perNamespaceLimit
   */
  function* visibleRows(db, selection, maskedRead, after = null, perNamespaceLimit = Infinity) {
    // Bind the exact time when SQLite can represent it. The remaining keyset
    // comparison also handles equal times across namespaces.
    const timeBound = after && after.updatedAtUs <= maxSqlInteger ? [after.updatedAtUs] : [];
    const rowSource = `FROM cairn_memories AS m WHERE ${LIVE_SCOPE}
      AND historical = 0 ${timeBound.length ? "AND updated_at_us <= ?" : ""}
      ORDER BY updated_at_us DESC, id DESC`;
    const rows = db.prepare(`SELECT ${MEMORY_COLUMNS} ${rowSource}`);
    for (const namespace of selection.namespaces) {
      if (namespace === "") continue; // No rows can be stored in an empty namespace.
      const scope = { owner: selection.owner, namespace };
      const policy = scopedSuppression(db, scope, hashSession);
      let remaining = perNamespaceLimit;
      for (const record of receiptReadSafety.deliveryRows(db, scope, policy, rows.iterate(...scopeKey(scope), ...timeBound), row => String(row.id))) {
        const entry = decodeEntry(scope, record);
        if (after && recentOrder(entry.row, after) <= 0) continue;
        if (!matchesFilters(selection, entry.row)) continue;
        if (policy.hides(entry) || receiptReadSafety.deliveryHidden(db, scope, policy, entry.row.id, maskedRead)) continue;
        yield entry.row;
        if (--remaining === 0) break;
      }
    }
  }

  /** @param {Connection} db @param {RetrievalScope} selection @param {readonly ItemRef[]} refs
   * @param {boolean} includeHistorical
   * @param {import("./masked-read.mjs").MaskRead} [maskedRead]
   */
  function* visibleRefs(db, selection, refs, includeHistorical, maskedRead) {
    const namespaces = new Set(selection.namespaces);
    /** @type {Map<Namespace, ReturnType<typeof scopedSuppression>>} */
    const policies = new Map();
    const references = copyArray(refs);
    for (const [position, ref] of references.entries()) {
      if (!ref || typeof ref !== "object") invalidInput();
      const { type, id, namespace } = ref;
      if ((type !== "memory" && type !== "raw" && type !== "card") ||
          typeof id !== "string" || !validNamespace(namespace)) invalidInput();
      if (type !== "memory" || !namespaces.has(namespace) || namespace === "" ||
          !id || /[\u0000\uD800-\uDFFF]/u.test(id)) continue;

      const scope = { owner: selection.owner, namespace };
      const entry = readEntry(db, scope, id);
      if (!entry || (!includeHistorical && entry.row.historical) || !matchesFilters(selection, entry.row)) continue;
      let policy = policies.get(namespace);
      if (!policy) {
        policy = scopedSuppression(db, scope, hashSession);
        policies.set(namespace, policy);
        if (maskedRead && policy.ownerMarked) receiptReadSafety.primeDelivery(db, scope, policy,
          references.flatMap(other => other?.type === "memory" && other.namespace === namespace ? [other.id] : []));
      }
      if (!policy.hides(entry) && !(maskedRead && receiptReadSafety.deliveryHidden(db, scope, policy, id, maskedRead))) {
        yield { entry, policy, position };
      }
    }
  }

  /** @type {VectorCandidates} */
  const vector = {
    vector(tx, scope, query, model, depth, options = {}) {
      let stopAt = 0;
      return readMaskedProjection(maskedRead => port(tx, scope?.owner, {}, db => {
        const selection = readSet(tx.owner, scope);
        validateLimit(depth);
        if (typedArrayTag?.call(query) !== "Float32Array" || !query.length || typeof model !== "string" || !model) invalidInput();
        const values = Array.from(new Float32Array(query));
        const scale = vectorScale(values);
        if (!Number.isFinite(scale)) invalidInput();
        const snapshot = cache?.read(db, tx.readOnly) ?? (tx.readOnly ? cache?.completeStartup(db, tx, options, monotonicMs) : undefined);
        if (!snapshot) return incompleteVector();
        const generation = snapshot;
        const modelId = generation.models.get(model);
        stopAt ||= now() + vectorReadMs;
        const hidden = vectorFilter(db, selection.owner, generation, hashSession, receiptReadSafety, maskedRead);
        const scaled = scale ? values.map(value => value / scale) : [];
        const norm = scaled.reduce((sum, value) => sum + value * value, 0);
        const inverseNorm = norm ? 1 / Math.sqrt(norm) : 0;
        // A complete tie keeps read-set order, as in the reference adapter's stable sort.
        const namespaceOrder = new Map(selection.namespaces.map((namespace, index) => [namespace, index]));
        /** @param {VectorCandidate} row */
        function sortTime(row) {
          const target = { owner: selection.owner, namespace: row.ref.namespace };
          const stamp = timeLookup.get(...scopeKey(target), row.ref.id)?.sort_key;
          return row.updatedAtUs ??= BigInt(String(stamp));
        }
        /** @param {VectorCandidate} a @param {VectorCandidate} b */
        const tieOrder = (a, b) =>
          compareUtf8(b.ref.id, a.ref.id) || (namespaceOrder.get(a.ref.namespace) ?? 0) - (namespaceOrder.get(b.ref.namespace) ?? 0);
        /** @param {VectorCandidate} a @param {VectorCandidate} b */
        const approxOrder = (a, b) => a.distance - b.distance ||
          compareSortKey(b.updatedAtUs ?? sortTime(b), a.updatedAtUs ?? sortTime(a)) || tieOrder(a, b);
        /** @type {VectorCandidate[]} */
        const heap = [];
        const timeLookup = db.prepare(`SELECT CAST(updated_at_us AS TEXT) AS sort_key
          FROM cairn_memories WHERE ${LIVE_SCOPE} AND id = ?`);
        let eligible = 0;
        let embedded = 0;

        /** @param {string} id @param {Namespace} namespace @param {number} slot */
        function consider(id, namespace, slot) {
          if (hidden?.(id, namespace)) return;
          eligible++;
          if (!norm || !matchesVectorTarget(generation, slot, modelId, scaled.length)) return;
          embedded++;
          const distance = approximateDistance(scaled, inverseNorm, generation, slot);
          if (heap.length === vectorPoolSize && distance > heap[0].distance) return;
          keepBest(heap, { ref: { type: "memory", id, namespace }, distance, revision: generation.revisions[slot] }, vectorPoolSize, approxOrder);
        }

        if (!scanVectorSlots(db, selection, generation, () => now() >= stopAt, consider)) return incompleteVector();
        const livePoolRow = `FROM cairn_memories WHERE ${LIVE_SCOPE} AND historical = 0 AND id = ?`;
        const poolRows = db.prepare(`SELECT ${MEMORY_COLUMNS} ${livePoolRow}`);
        const poolVectors = db.prepare(`SELECT revision, CAST(updated_at_us AS TEXT) AS sort_key, ${vectorJsonColumns} ${livePoolRow}`);
        const scratch = new Float64Array(Math.min(scaled.length, 2048));
        /** @type {Map<Namespace, ReturnType<typeof scopedSuppression>>} */
        const policies = new Map();
        /** @type {VectorRow[]} */
        const rows = [];
        for (const { ref, revision } of heap) {
          if (now() >= stopAt) return incompleteVector();
          const target = { owner: selection.owner, namespace: ref.namespace };
          let policy = policies.get(ref.namespace);
          if (!policy) {
            policy = scopedSuppression(db, target, hashSession);
            policies.set(ref.namespace, policy);
          }
          const needsEvidence = policy.facts.length > 0 || policy.legacy.size > 0;
          const record = (needsEvidence ? poolRows : poolVectors).get(...scopeKey(target), ref.id);
          if (!record || record.revision !== revision) return incompleteVector();
          // The metadata scan applied request filters in this snapshot.
          // Load the full canonical row whenever its privacy evidence matters.
          const entry = needsEvidence ? decodeEntry(target, record) : null;
          if (entry && policy.hides(entry)) return incompleteVector();
          const storedModel = entry ? entry.row.embedding?.model : decodeJson(record.model);
          const stored = entry ? entry.row.embedding?.vector : decodeCoordinates(record.coordinates, scratch, true);
          if (storedModel !== model || stored?.length !== scaled.length) return incompleteVector();
          const distance = cosineDistance(scaled, norm, stored);
          if (distance === undefined) return incompleteVector();
          rows.push({ ref, distance, updatedAtUs: BigInt(String(record.sort_key)) });
        }
        rows.sort((a, b) => a.distance - b.distance || compareSortKey(b.updatedAtUs, a.updatedAtUs) ||
          compareUtf8(b.ref.id, a.ref.id) ||
          (namespaceOrder.get(a.ref.namespace) ?? 0) - (namespaceOrder.get(b.ref.namespace) ?? 0));
        return { rows: rows.slice(0, depth), coverage: vectorCoverage(eligible, embedded, depth) };
      }));
    },
  };

  return {
    ...(cache ? { vector } : {}),
    lexical: {
      lexical(tx, scope, query, depth) {
        // A hidden citation changes the BM25 corpus. On a read-only replay
        // only its source verdict can have changed. Keep the filtered document
        // fields, never the connection, policy or a writer's provisional rows.
        /** @type {{ ref: ReturnType<typeof memoryRef>, text: string, updatedAtUs: bigint }[] | undefined} */
        let corpus;
        /** @type {string[]} */
        let terms;
        return readMaskedProjection(maskedRead => port(tx, scope?.owner, {}, db => {
          if (corpus) {
            const policies = new Map();
            return corpus.filter(({ ref: { id, namespace } }) => {
              const target = { owner: tx.owner, namespace };
              let policy = policies.get(namespace);
              if (!policy) policies.set(namespace, policy = scopedSuppression(db, target, hashSession));
              return !receiptReadSafety.deliveryHidden(db, target, policy, id, maskedRead);
            });
          }
          const selection = readSet(tx.owner, scope);
          validateLimit(depth);
          if (typeof query !== "string") invalidInput();
          terms = tokenizeT1(query);
          if (terms.length === 0) return [];
          const documents = Array.from(visibleRows(db, selection, maskedRead), row =>
            ({ ref: memoryRef(row), updatedAtUs: row.updatedAtUs, text: row.text }));
          if (readMemoConnection(db)) corpus = documents;
          return documents;
        })).then(documents => {
          const rows = documents.length ? rankLexical(documents, terms, depth) : [];
          return { rows, matched: rows.length > 0 };
        });
      },
    },
    fence: {
      async visibleSources(tx, scope, sources) {
        return readMaskedProjection(maskedRead => port(tx, scope.owner, {}, db => {
          const policy = scopedSuppression(db, scope, hashSession);
          return sources.map(source => !receiptReadSafety.deliveryHidden(db, scope, policy, source, maskedRead));
        }));
      },
      allowsMemoryWrite(tx, scope, id, includeHistorical = false) {
        return port(tx, scope.owner, {}, db => {
          const namespace = scope.namespace;
          const selection = { owner: tx.owner, namespaces: [namespace] };
          return !visibleRefs(db, selection, [{ type: "memory", namespace, id }], includeHistorical).next().done;
        });
      },
      async assertVisible(tx, scope, refs, intent) {
        // Core supplies a new read transaction for the final delivery check.
        const { selection, references, visible, raw: candidates } = await readMaskedProjection(maskedRead => port(tx, scope?.owner, {}, db => {
          const selection = readSet(tx.owner, scope);
          const references = copyArray(refs);
          const visible = Array.from(visibleRefs(db, selection, references, intent === "read", maskedRead), ({ entry }) => memoryRef(entry.row));
          const raw = visibleRawRows(db, selection, references);
          return { selection, references, visible, raw };
        }));
        const raw = (await resolveMaskedRows(candidates)).map(({ ref: { type, id, namespace } }) => ({ type, id, namespace }));
        if (!visibleCardRefs || !references.some(ref => ref.type === "card")) return [...visible, ...raw];
        const cards = await visibleCardRefs(tx, selection, references);
        const qualified = new Set([...visible, ...cards].map(({ type, namespace, id }) => JSON.stringify([type, namespace, id])));
        return [...references.filter(({ type, namespace, id }) => qualified.has(JSON.stringify([type, namespace, id]))), ...raw];
      },
      async readVisibleRawApplied(tx, scope, refs) {
        const candidates = await port(tx, scope?.owner, {}, db => {
          const selection = readSet(tx.owner, scope);
          const references = selection.namespaces.flatMap(namespace => refs.map(ref => ({
            type: /** @type {const} */ ("raw"), namespace,
            id: typeof ref === "string" ? ref : JSON.stringify([tx.owner, namespace, ref.client, ref.sessionId, ref.messageId]),
          })));
          return visibleRawRows(db, selection, references);
        });
        return (await resolveMaskedRows(candidates)).map(original =>
          ({ original, text: original.content, steps: [], appliedVersion: 0 }));
      },
      async readVisibleRaw(tx, scope, refs, matchesVersion) {
        const candidates = await port(tx, scope?.owner, {}, db => {
          const selection = readSet(tx.owner, scope);
          return visibleRawRows(db, selection, copyArray(refs));
        });
        return (await resolveMaskedRows(candidates)).filter(row => matchesVersion(row));
      },
    },
    receiptRoles: {
      async roles(tx, scope, refs) {
        const statements = await readStatements(tx, scope, refs, false);
        return new Map([...statements].map(([position, { roles }]) => [position, roles]));
      },
      statements(tx, scope, refs) {
        return readStatements(tx, scope, refs, true);
      },
    },
    hydrate: {
      hydrate(tx, scope, refs, intent) {
        return readMaskedProjection(maskedRead => port(tx, scope?.owner, {}, db => {
          const selection = readSet(tx.owner, scope);
          if (intent !== "recall" && intent !== "read" && intent !== "export") invalidInput();
          const lineageHash = visibleCardRefs && intent === "read" && !tx.readOnly ? hashSession : undefined;
          return Array.from(visibleRefs(db, selection, refs, intent !== "recall", maskedRead),
            ({ entry, policy }) => hydrateRow(db, entry, policy, lineageHash));
        }));
      },
    },
    recent: {
      recent(tx, scope, page) {
        return readMaskedProjection(async (maskedRead, takeChecks) => {
          const selection = await port(tx, scope?.owner, {}, () => readSet(tx.owner, scope));
          if (!page || typeof page !== "object") invalidInput();
          const { cursor, limit } = page;
          validateLimit(limit);
          const after = cursor === null ? null : decodeRecent(cursor);
          const rows = [];
          let remaining = recentBudget;
          for (const namespace of selection.namespaces) {
            if (namespace === "") continue;
            const target = { owner: selection.owner, namespace };
            let needed = limit + 1;
            /** @type {RecentKey | null} */
            let position = after;
            while (needed > 0) {
              const start = position;
              const batch = await port(tx, selection.owner, {}, db => {
                const policy = scopedSuppression(db, target, hashSession);
                const bound = start && start.updatedAtUs <= maxSqlInteger ? start : null;
                const size = Math.min(recentBatch, remaining);
                // A tied key in a later namespace still belongs to the page.
                const op = bound && compareNamespaces(namespace, bound.scope.namespace) > 0 ? "<=" : "<";
                const statement = db.prepare(`SELECT ${MEMORY_COLUMNS} FROM cairn_memories AS m WHERE ${LIVE_SCOPE}
                  AND historical = 0 ${bound ? `AND (updated_at_us, id) ${op} (?, ?)` : ""}
                  ORDER BY updated_at_us DESC, id DESC${policy.ownerMarked ? " LIMIT ?" : ""}`);
                const stream = statement.iterate(...scopeKey(target), ...(bound ? [bound.updatedAtUs, bound.id] : []),
                  ...(policy.ownerMarked ? [size + 1] : []));
                const candidates = [];
                let more = false;
                let scanned = 0;
                for (const record of receiptReadSafety.deliveryRows(db, target, policy, stream, row => String(row.id))) {
                  if (policy.ownerMarked && scanned === size) { more = true; break; }
                  const entry = decodeEntry(target, record);
                  position = entry.row;
                  scanned++;
                  if (!matchesFilters(selection, entry.row) || policy.hides(entry)) continue;
                  // Each row detaches its queue. Sharing the synchronous
                  // collector would reuse a provisional clear for a sibling.
                  const hidden = receiptReadSafety.deliveryHidden(db, target, policy, entry.row.id, maskedRead.bind(null));
                  const visible = takeChecks();
                  if (!hidden) candidates.push({ row: entry.row, visible });
                  if (!policy.ownerMarked && candidates.length >= needed) break;
                }
                return { candidates, more, cost: policy.ownerMarked ? scanned : 0 };
              });
              remaining -= batch.cost;
              for (const { row, visible } of batch.candidates) {
                if (!await visible()) continue;
                rows.push(row);
                if (--needed === 0) break;
              }
              if (!batch.more) break;
              if (!remaining && needed) {
                // Only a single ordered stream can certify its prefix without
                // inspecting the other namespaces.
                const items = selection.namespaces.length === 1 ? rows.slice(0, limit) : [];
                const last = items.at(-1);
                return { items, nextCursor: last ? encodeRecent(last) : null, coverage: { complete: false } };
              }
            }
          }
          rows.sort(recentOrder);
          const items = rows.slice(0, limit);
          const last = items.at(-1);
          return { items, nextCursor: last && rows.length > limit ? encodeRecent(last) : null };
        });
      },
    },
    snapshot: {
      findMemory: {
        stateToken(tx, scope) {
          return port(tx, scope?.owner, {}, db => memoryStateToken(db, readSet(tx.owner, scope)));
        },
        assertUnchanged(tx, scope, token) {
          return port(tx, scope?.owner, {}, db => {
            if (token !== memoryStateToken(db, readSet(tx.owner, scope))) throw new CoreError("cursor_stale");
          });
        },
      },
      stateToken(tx, scope) {
        return port(tx, scope?.owner, {}, db => stateToken(db, readSet(tx.owner, scope)));
      },
      assertUnchanged(tx, scope, token) {
        return port(tx, scope?.owner, {}, db => {
          const selection = readSet(tx.owner, scope);
          validateSnapshotToken(token);
          if (token !== stateToken(db, selection)) throw new CoreError("cursor_stale");
        });
      },
    },
  };
}
