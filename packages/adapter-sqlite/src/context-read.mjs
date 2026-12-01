import { CoreError } from "@cairn-ink/core";
import { visibleSqliteCardRows } from "./context-lexical.mjs";
import { contextDeadline, contextEpochs, namespaceCardGenerations, namespaceEpochs } from "./context-read-state.mjs";
import { addressReceipt, exactReceiptTurn, reconcileRawInventory, withRawEvidence } from "./context-raw-read.mjs";
import { decodeCardVector, DOCUMENT_CARD_SEARCH_TEXT_VERSION, readCardLinks, readCardRow } from "./document-card-rows.mjs";
import { anchorsVisible, receiptProjector, storedEvidence } from "./inspect.mjs";
import { decodeJson, LIVE_SCOPE, readEntry } from "./memory-rows.mjs";
import { readRawRow } from "./raw-rows.mjs";
import { compareNamespaces, compareStrings } from "./retrieval-snapshot.mjs";
import { keepBest } from "./retrieval.mjs";
import { invalidInput, scopeKey } from "./storage-values.mjs";
import { scopedSuppression } from "./suppressions.mjs";

/** @import { ContextCardRef, ContextEvidenceRow, ContextReadFields, ContextReadIntent, ContextReadSet, ContextReadStore,
 * Scope, Tx, UnitOfWork } from "@cairn-ink/core/ports" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @import { ReceiptProjector, ReceiptReadSafety } from "./inspect.mjs" */
/** @import { Policy } from "./receipt-read-safety.mjs" */
/** @typedef {Extract<ContextEvidenceRow, {type: "memory"}>} Evidence */
/** @typedef {Evidence["receipts"][number]} EvidenceReceipt */

/** @typedef {import("./context-lexical.mjs").LoadCards} LoadCards */
/** @typedef {{ ref: ContextCardRef, updatedAtUs: bigint, vector: Float32Array, norm: number }} Vector */
/** @typedef {{ ref: ContextCardRef, updatedAtUs: bigint, distance: number }} Match */

const RECEIPT_LIMIT = 16;

/** @param {Connection} db @param {Scope} scope @param {string} id @param {ContextReadIntent} intent
 * @param {ReturnType<typeof scopedSuppression>} policy @returns {ContextEvidenceRow | null}
 */
function cardEvidence(db, scope, id, intent, policy) {
  const row = readCardRow(db, scope, id);
  if (row?.state !== "active") return null;
  const triggerMemoryRefs = readCardLinks(db, scope, id).flatMap(({ id, revision }) => {
    const entry = readEntry(db, scope, id);
    return entry && (intent === "history" || !entry.row.historical) && !policy.hides(entry)
      ? [{ type: /** @type {const} */ ("memory"), scope, id, revision }] : [];
  });
  return { type: "card", lineageStamp: null, item: {
    type: "card", ref: { type: "card", scope, id, revision: Number(row.revision), bodyRevision: Number(row.body_revision) },
    title: String(row.title), body: String(row.body),
    origin: row.origin === "import" || row.origin === "manual" ? row.origin : "router", state: "active",
    triggerMemoryRefs, bindings: [], support: {}, qualification: {}, provenance: {},
  } };
}

/** @param {Connection} db @param {Scope} scope @param {string} id @param {ReceiptProjector} project
 * @param {Policy} policy @param {ReceiptReadSafety} receiptReadSafety @param {boolean} current
 * @param {boolean} includeRaw @returns {Pick<Evidence, "receipts" | "receiptCoverage">}
 */
function receiptEvidence(db, scope, id, project, policy, receiptReadSafety, current, includeRaw) {
  const rows = db.prepare(`SELECT i.id, i.memory_id, i.excerpt, i.position, CAST(i.created_at_us AS TEXT) AS time,
      r.body, r.legacy_receipt_key
    FROM cairn_inspect_receipts i JOIN cairn_receipts r USING (owner_id, namespace_key, memory_id, ordinal)
    WHERE i.owner_id = ? AND i.namespace_key = ? AND i.memory_id = ?
    ORDER BY i.created_at_us, i.id`).iterate(...scopeKey(scope), id);
  /** @type {EvidenceReceipt[]} */
  const receipts = [];
  let examined = 0;
  for (const row of rows) {
    examined++;
    const safe = row.excerpt === null && current
      ? addressReceipt(db, scope, id, policy, receiptReadSafety, row) : project(row)?.receipt;
    if (!safe) continue;
    if (receipts.length === RECEIPT_LIMIT) break;
    const archived = includeRaw && row.excerpt !== null ? readRawRow(db, scope, safe, safe.messageId) : undefined;
    receipts.push(archived && exactReceiptTurn(db, scope, id, safe, archived)
      ? withRawEvidence(scope, safe, archived) : safe);
  }
  const exhausted = examined > RECEIPT_LIMIT;
  const withheld = examined - receipts.length;
  return { receipts, receiptCoverage: { status: exhausted || withheld ? "budget_exhausted" : "complete",
    included: receipts.length, omitted: exhausted ? null : withheld } };
}

/**
 * @param {UnitOfWork} uow @param {Port} port @param {SessionHasher} hashSession @param {ReceiptReadSafety} receiptReadSafety
 * @param {ContextReadStore["identity"]} identity @param {ReturnType<typeof import("./context-lexical.mjs").createContextLexical>} index
 * @param {string} storeKey @param {() => number} monotonicMs @param {ContextReadStore["raw"]} [raw]
 * @param {ContextReadStore["documentCardAmendmentSource"]} [documentCardAmendmentSource] @returns {ContextReadStore}
 */
export function createContextReadStore(uow, port, hashSession, receiptReadSafety, identity, index, storeKey, monotonicMs, raw,
  documentCardAmendmentSource) {
  const cards = Boolean(documentCardAmendmentSource);
  return {
    maintenanceAvailable: true,
    identity,
    ...(raw && { raw }),
    ...(documentCardAmendmentSource && { documentCardAmendmentSource }),
    async memoryVectorsStoredForTarget(tx, { owner, namespaces }, options) {
      const stopped = contextDeadline(options, monotonicMs);
      const { model, dimensions } = options.target;
      if (!tx.readOnly || stopped()) return false;
      return port(tx, owner, {}, db => {
        const rows = db.prepare(`SELECT id, json_extract(body, '$.embedding.model') = ?
          AND json_array_length(body, '$.embedding.vector') = ? AS matches_target
          FROM cairn_memories WHERE ${LIVE_SCOPE} AND historical = 0`);
        for (const namespace of namespaces) {
          if (stopped()) return false;
          const scope = { owner, namespace };
          const policy = scopedSuppression(db, scope, hashSession);
          for (const { id, matches_target } of rows.iterate(model, dimensions, ...scopeKey(scope))) {
            if (stopped()) return false;
            if (matches_target !== 1) continue;
            if (policy.facts.length || policy.legacy.size) {
              const entry = readEntry(db, scope, String(id));
              if (!entry || policy.hides(entry)) continue;
            }
            return !stopped();
          }
        }
        return false;
      });
    },
    async prepareLexical(readSet, selection, options) {
      return uow.run(readSet.owner, {}, async tx => {
        const stopped = contextDeadline(options, monotonicMs);
        const metrics = await port(tx, readSet.owner, { write: true }, db => {
          const epochs = contextEpochs(db, readSet);
          const metrics = index.reconcile(db, readSet, selection, epochs, stopped);
          if (raw) reconcileRawInventory(db, readSet, epochs, storeKey, stopped);
          return metrics;
        });
        if (!cards || !selection.types.includes("card")) return metrics;
        const deadline = options.deadlineAtMs ?? Infinity;
        const remaining = Math.max(0, deadline - monotonicMs());
        const bounded = Number.isFinite(deadline) && selection.types.includes("memory");
        // After rebuilding memories, give cards at most a third of the time left.
        // The shared transaction still has to commit before search and delivery.
        const reserve = bounded ? remaining * 2 / 3 : Math.min(250, remaining / 2);
        const cardStopped = contextDeadline({ ...options, deadlineAtMs: deadline - reserve }, monotonicMs);
        const cardMetrics = await index.reconcileCards(tx, readSet, selection, cardStopped, bounded);
        return {
          canonicalRows: metrics.canonicalRows + cardMetrics.canonicalRows,
          sidecarRows: metrics.sidecarRows + cardMetrics.sidecarRows,
          textRows: metrics.textRows + cardMetrics.textRows,
          textUnits: metrics.textUnits + cardMetrics.textUnits,
          transformed: metrics.transformed + cardMetrics.transformed,
          removed: metrics.removed + cardMetrics.removed,
        };
      });
    },
    observeIndex: index.observeIndex,
    lexical: index.lexical,
    async snapshotState(tx, readSet, types) {
      // Namespace epochs cover stored evidence and scoped suppression changes.
      // Evidence fences recheck receipt safety, and Raw revalidates its own witness.
      return port(tx, readSet.owner, {}, db => {
        const generations = types.includes("card") ? namespaceCardGenerations(db, readSet) : undefined;
        return namespaceEpochs(db, readSet).map((memory, i) => ({
          memory, ...(generations && { card: generations[i] }),
        }));
      });
    },
    async evidence(tx, readSet, refs, intent) {
      return port(tx, readSet.owner, {}, db => {
        /** @param {Scope} scope */
        const inScope = scope => scope.owner === readSet.owner && readSet.namespaces.includes(scope.namespace);
        if (refs.some(({ type, scope }) => (!cards || type !== "card") && !inScope(scope))) {
          throw new CoreError("authority_required");
        }
        /** @type {Map<Scope["namespace"], ReturnType<typeof scopedSuppression>>} */
        const policies = new Map();
        /** @param {Scope} scope */
        function policyFor(scope) {
          let policy = policies.get(scope.namespace);
          if (!policy) {
            policy = scopedSuppression(db, scope, hashSession);
            policies.set(scope.namespace, policy);
          }
          return policy;
        }
        return refs.map(ref => {
          const { scope, id, type } = ref;
          if (type === "card") return cards && inScope(scope) ? cardEvidence(db, scope, id, intent, policyFor(scope)) : null;
          const entry = type === "memory" ? readEntry(db, scope, id) : undefined;
          if (!entry || (intent === "current" && entry.row.historical)) return null;
          const policy = policyFor(scope);
          if (policy.hides(entry)) return null;
          const project = receiptProjector(db, scope, policy, receiptReadSafety);
          const stored = storedEvidence(db, scope, id);
          const qualification = stored?.qualification ? /** @type {ContextReadFields} */ (decodeJson(stored.qualification)) : null;
          const { revision, text, historical, kind, origin, confidence } = entry.row;
          return {
            type: "memory", ref: { type: "memory", scope, id, revision }, text,
            metadata: { state: historical ? "historical" : "active", reviewState: "none",
              filing: { status: stored?.filing === "filed" ? "filed" : "unfiled" }, kind, origin, confidence },
            qualification: qualification && anchorsVisible(db, scope, id, project, qualification.anchors) ? qualification : null,
            attribution: { status: "unassessed", commitment: "unknown" },
            sourceAccess: historical ? "unavailable-for-noncurrent-memory" : "available",
            ...receiptEvidence(db, scope, id, project, policy, receiptReadSafety, !historical, Boolean(raw) && !historical),
          };
        });
      });
    },
  };
}

const cardVectorPageSize = 32;
const maxCardVectorCacheBytes = 64 * 1024 * 1024;

/** @param {Float32Array} vector */
function cardVectorNorm(vector) {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i];
  return Math.sqrt(sum);
}

/** @param {Parameters<typeof decodeCardVector>[0]} bytes @param {number} dimensions */
function usableCardVector(bytes, dimensions) {
  const vector = decodeCardVector(bytes, dimensions);
  const norm = vector ? cardVectorNorm(vector) : 0;
  return vector && norm && Number.isFinite(norm) ? { vector, norm } : undefined;
}

/** @param {Match} a @param {Match} b */
function cardVectorOrder(a, b) {
  const timeOrder = a.updatedAtUs === b.updatedAtUs ? 0 : a.updatedAtUs < b.updatedAtUs ? 1 : -1;
  return a.distance - b.distance || timeOrder || compareStrings(b.ref.id, a.ref.id) ||
    compareNamespaces(a.ref.scope.namespace, b.ref.scope.namespace);
}

/** @param {Port} port @param {LoadCards} loadCards @param {() => number} monotonicMs */
export function createContextCardVector(port, loadCards, monotonicMs) {
  // One snapshot per connection, containing only the current (id, hash, model)
  // projection. Writer transactions can read their own changes without publishing them.
  /** @type {{ key: string, eligible: number, vectors: Map<string, Vector> } | undefined} */
  let cache;
  let cacheRevision = 0;

  /** @param {Tx} tx @param {Scope} scope @param {string} after @param {string} model
   * @param {number} dimensions @param {() => boolean} stopped */
  async function visibleVectorPage(tx, scope, after, model, dimensions, stopped) {
    const { candidates, lastId, scanned } = await port(tx, scope.owner, {}, db => {
      const rows = db.prepare(`SELECT c.id, c.state, c.content_hash, c.revision, c.body_revision,
          CAST(c.updated_at_us AS TEXT) AS sort_key, v.vector
        FROM cairn_document_cards c LEFT JOIN cairn_document_card_vectors v
          ON (v.owner_id, v.namespace_key, v.card_id) = (c.owner_id, c.namespace_key, c.id)
          AND v.model = ? AND v.text_version = ? AND v.content_hash = c.content_hash AND v.dimensions = ?
          AND c.state = 'active'
        WHERE c.owner_id = ? AND c.namespace_key = ? AND c.id > ?
        ORDER BY c.id LIMIT ?`);
      const candidates = [];
      let lastId = after, scanned = 0;
      for (const row of rows.iterate(model, DOCUMENT_CARD_SEARCH_TEXT_VERSION, dimensions, ...scopeKey(scope), after, cardVectorPageSize)) {
        if (stopped()) break;
        const id = String(row.id);
        lastId = id;
        scanned++;
        if (row.state !== "active") continue;
        candidates.push({ ref: { type: /** @type {const} */ ("card"), namespace: scope.namespace, id },
          contentHash: String(row.content_hash),
          revision: Number(row.revision), bodyRevision: Number(row.body_revision),
          updatedAtUs: BigInt(String(row.sort_key)), bytes: row.vector });
      }
      return { candidates, lastId, scanned };
    });
    const rows = candidates.length && !stopped()
      ? (await visibleSqliteCardRows(loadCards, tx, scope, candidates, stopped, true)).rows : [];
    return { rows, lastId, scanned };
  }

  /** @type {NonNullable<ContextReadStore["cardVector"]>} */
  async function cardVector(tx, readSet, query, model, depth, options) {
    const stopped = contextDeadline(options, monotonicMs);
    let eligible = 0, embedded = 0;
    const incompleteCardVectors = () => ({ rows: [], coverage: { eligible, embedded, complete: false } });
    if (stopped()) return incompleteCardVectors();
    if (!Number.isSafeInteger(depth) || depth < 0) invalidInput();
    const coordinates = new Float32Array(query);
    const dimensions = coordinates.length, queryNorm = cardVectorNorm(coordinates);
    if (stopped()) return incompleteCardVectors();
    const { owner, namespaces } = readSet;
    const key = tx.readOnly ? await port(tx, owner, {}, db => JSON.stringify([
      owner, namespaces, readSet.accessGenerations, model, dimensions,
      namespaceCardGenerations(db, readSet), contextEpochs(db, readSet), db.prepare("PRAGMA data_version").get()?.data_version,
    ])) : undefined;
    if (stopped()) return incompleteCardVectors();
    const revision = cacheRevision;
    /** @type {Match[]} */
    const matches = [];

    /** @param {Vector} row */
    function score({ ref, updatedAtUs, vector, norm: vectorNorm }) {
      embedded++;
      if (!depth || !queryNorm || !Number.isFinite(queryNorm)) return;
      let dot = 0;
      for (let i = 0; i < dimensions; i++) dot += coordinates[i] * vector[i];
      const distance = 1 - Math.max(-1, Math.min(1, dot / (queryNorm * vectorNorm)));
      keepBest(matches, { ref, updatedAtUs, distance }, depth, cardVectorOrder);
    }

    const cached = cache?.key === key ? cache : undefined;
    if (cached) {
      eligible = cached.eligible;
      for (const vector of cached.vectors.values()) {
        if (stopped()) return incompleteCardVectors();
        score(vector);
        if (embedded % 256 === 0 && options.signal) await Promise.resolve();
      }
    } else {
      /** @type {Map<string, Vector> | undefined} */
      let vectors = key === undefined ? undefined : new Map();
      let cacheBytes = 0;
      for (const namespace of namespaces) {
        const scope = { owner, namespace };
        let after = "";
        while (!stopped()) {
          const { rows: visible, lastId, scanned } = await visibleVectorPage(tx, scope, after, model, dimensions, stopped);
          if (stopped()) return incompleteCardVectors();
          eligible += visible.length;
          for (const { ref: { id }, contentHash, revision, bodyRevision, updatedAtUs, bytes } of visible) {
            if (stopped()) return incompleteCardVectors();
            const usable = usableCardVector(bytes, dimensions);
            if (!usable) continue;
            const row = { ref: { type: /** @type {const} */ ("card"), scope, id, revision, bodyRevision },
              updatedAtUs, ...usable };
            score(row);
            if (vectors) {
              const vectorKey = JSON.stringify([namespace, id, contentHash, model]);
              cacheBytes += usable.vector.byteLength + vectorKey.length * 2 + 256;
              if (cacheBytes > maxCardVectorCacheBytes) vectors = undefined;
              else vectors.set(vectorKey, row);
            }
          }
          after = lastId;
          if (scanned < cardVectorPageSize) break;
          if (options.signal) await Promise.resolve();
        }
        if (stopped()) return incompleteCardVectors();
      }
      if (key !== undefined && revision === cacheRevision) cache = vectors && { key, eligible, vectors };
    }
    matches.sort(cardVectorOrder);
    const rows = matches.map(({ ref, distance }) => ({ ref: { ...ref, scope: { ...ref.scope } }, distance }));
    return stopped() ? incompleteCardVectors() : { rows, coverage: { eligible, embedded, complete: embedded === eligible } };
  }

  /** @param {Tx} tx @param {ContextReadSet} readSet
   * @param {Parameters<NonNullable<ContextReadStore["cardVectorsStoredForTarget"]>>[2]} options
   * @param {boolean} requireComplete */
  async function probeTarget(tx, { owner, namespaces }, options, requireComplete) {
    if (!options?.target) throw new CoreError("invalid_input");
    const stopped = contextDeadline(options, monotonicMs);
    const { model, dimensions } = options.target;
    if (!tx.readOnly || !model || !dimensions || stopped()) return false;
    let hasEligible = false;
    for (const namespace of namespaces) {
      const scope = { owner, namespace };
      let after = "";
      while (!stopped()) {
        const { rows, lastId, scanned } = await visibleVectorPage(tx, scope, after, model, dimensions, stopped);
        if (stopped()) return false;
        for (const { bytes } of rows) {
          if (stopped()) return false;
          if (usableCardVector(bytes, dimensions)) {
            if (!requireComplete) return !stopped();
            hasEligible = true;
          } else if (requireComplete) return false;
        }
        after = lastId;
        if (scanned < cardVectorPageSize) break;
        if (options.signal) await Promise.resolve();
      }
    }
    return hasEligible && !stopped();
  }

  return {
    cardVector,
    /** @type {NonNullable<ContextReadStore["cardVectorsStoredForTarget"]>} */
    cardVectorsStoredForTarget: (tx, readSet, options) => probeTarget(tx, readSet, options, true),
    /** @type {NonNullable<ContextReadStore["cardVectorsStored"]>} */
    async cardVectorsStored(tx, readSet, options) {
      if (options.target) return probeTarget(tx, readSet, { ...options, target: options.target }, false);
      const { owner, namespaces } = readSet;
      const stopped = contextDeadline(options, monotonicMs);
      if (stopped()) return false;
      return port(tx, owner, {}, db => {
        const exists = db.prepare(`SELECT EXISTS (SELECT 1 FROM cairn_document_card_vectors v
          JOIN cairn_document_cards c ON (c.owner_id, c.namespace_key, c.id) = (v.owner_id, v.namespace_key, v.card_id)
          WHERE v.owner_id = ? AND v.namespace_key = ? AND c.state = 'active'
            AND v.text_version = ? AND v.content_hash = c.content_hash) AS stored`);
        return namespaces.some(namespace => !stopped() &&
          exists.get(...scopeKey({ owner, namespace }), DOCUMENT_CARD_SEARCH_TEXT_VERSION)?.stored === 1);
      });
    },
    clear() { cache = undefined; cacheRevision++; },
  };
}
