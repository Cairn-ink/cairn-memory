import { CoreError } from "@cairn-ink/core";
import { visibleSqliteCardRows } from "./context-lexical.mjs";
import { contextDeadline, contextEpochs, namespaceCardGenerations, namespaceEpochs } from "./context-read-state.mjs";
import { addressReceipt, exactReceiptTurn, reconcileRawInventory, withRawEvidence } from "./context-raw-read.mjs";
import { decodeCard, decodeCardVector, DOCUMENT_CARD_SEARCH_TEXT_VERSION, readCardRow } from "./document-card-rows.mjs";
import { readMaskedProjection } from "./masked-read.mjs";
import { anchorsVisible, receiptProjector, storedEvidence } from "./inspect.mjs";
import { decodeJson, readEntry } from "./memory-rows.mjs";
import { readRawRow } from "./raw-rows.mjs";
import { compareNamespaces, compareStrings } from "./retrieval-snapshot.mjs";
import { keepBest } from "./retrieval.mjs";
import { invalidInput, scopeKey } from "./storage-values.mjs";
import { scopedSuppression } from "./suppressions.mjs";

/** @import { CallOptions, ContextCardRef, ContextEvidenceRow, ContextReadFields, ContextReadIntent, ContextReadSet, ContextReadStore,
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
 * @param {Policy} policy @param {ReceiptReadSafety} receiptReadSafety
 * @param {import("./masked-read.mjs").MaskRead} maskedRead @returns {ContextEvidenceRow | null}
 */
function cardEvidence(db, scope, id, intent, policy, receiptReadSafety, maskedRead) {
  const row = readCardRow(db, scope, id);
  if (row?.state !== "active") return null;
  const { sourceMessage, sentences, sourceMemories } = decodeCard(db, scope, row);
  // Check source lineage here. Core evaluates linked memory identities at fetch time.
  /** @param {import("@cairn-ink/core/ports").DocumentCardSourceMessage} source */
  const visible = source => receiptReadSafety.cardEvidenceSourceVisible(db, scope, policy, source, maskedRead);
  if ((sourceMessage && !visible(sourceMessage)) || sentences.some(({ source }) => !visible(source))) return null;
  if (sourceMemories.some(link => receiptReadSafety.deliveryHidden(db, scope, policy, link.id, maskedRead))) return null;
  const triggerMemoryRefs = sourceMemories.flatMap(({ id, revision }) => {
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
 * @param {boolean} includeRaw @param {import("./masked-read.mjs").MaskRead} maskedRead @returns {Pick<Evidence, "receipts" | "receiptCoverage">}
 */
function receiptEvidence(db, scope, id, project, policy, receiptReadSafety, current, includeRaw, maskedRead) {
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
      ? addressReceipt(db, scope, id, policy, receiptReadSafety, row, undefined, undefined, maskedRead) : project(row)?.receipt;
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
 * @param {ContextReadStore["documentCardAmendmentSource"]} [documentCardAmendmentSource]
 * @returns {ContextReadStore}
 */
export function createContextReadStore(uow, port, hashSession, receiptReadSafety, identity, index, storeKey, monotonicMs, raw,
  documentCardAmendmentSource) {
  const cards = Boolean(documentCardAmendmentSource);
  return {
    maintenanceAvailable: true,
    identity,
    ...(raw && { raw }),
    ...(documentCardAmendmentSource && { documentCardAmendmentSource }),
    /** @param {CallOptions & { background?: boolean }} options */
    async prepareLexical(readSet, selection, options) {
      const stopped = contextDeadline(options, monotonicMs);
      if (options.background && stopped()) return { progressed: 0 };
      return uow.run(readSet.owner, {}, async tx => {
        const { metrics, progressed } = await port(tx, readSet.owner, { write: true }, db => {
          const epochs = contextEpochs(db, readSet);
          const result = index.reconcile(db, readSet, selection, epochs, stopped, options.background === true);
          if (raw) reconcileRawInventory(db, readSet, epochs, storeKey, stopped);
          return result;
        });
        if (!cards || !selection.types.includes("card")) {
          return { ...metrics, ...(options.background && { progressed: Number(progressed) }) };
        }
        const deadline = options.deadlineAtMs ?? Infinity;
        const remaining = Math.max(0, deadline - monotonicMs());
        const bounded = Number.isFinite(deadline) && (options.background || selection.types.includes("memory"));
        // Reserve time for the shared transaction to commit and for memory
        // search and delivery after the maintenance step.
        const deadlineAtMs = options.background ? deadline
          : bounded ? deadline - remaining + Math.min(250, remaining / 5)
          : deadline - Math.min(250, remaining / 2);
        const cardStopped = contextDeadline({ ...options, deadlineAtMs }, monotonicMs);
        const card = await index.reconcileCards(tx, readSet, selection, cardStopped, bounded, options.signal);
        const cardMetrics = card.metrics;
        return {
          canonicalRows: metrics.canonicalRows + cardMetrics.canonicalRows,
          sidecarRows: metrics.sidecarRows + cardMetrics.sidecarRows,
          textRows: metrics.textRows + cardMetrics.textRows,
          textUnits: metrics.textUnits + cardMetrics.textUnits,
          transformed: metrics.transformed + cardMetrics.transformed,
          removed: metrics.removed + cardMetrics.removed,
          ...(options.background && { progressed: Number(progressed || card.progressed) }),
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
      return readMaskedProjection(maskedRead => port(tx, readSet.owner, {}, db => {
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
            if (policy.ownerMarked) receiptReadSafety.primeDelivery(db, scope, policy,
              refs.flatMap(ref => ref.type === "memory" && ref.scope.namespace === scope.namespace ? [ref.id] : []));
          }
          return policy;
        }
        return refs.map(ref => {
          const { scope, id, type } = ref;
          if (type === "card") return cards && inScope(scope)
            ? cardEvidence(db, scope, id, intent, policyFor(scope), receiptReadSafety, maskedRead) : null;
          const entry = type === "memory" ? readEntry(db, scope, id) : undefined;
          if (!entry || (intent === "current" && entry.row.historical)) return null;
          const policy = policyFor(scope);
          if (policy.hides(entry) || receiptReadSafety.deliveryHidden(db, scope, policy, id, maskedRead)) return null;
          const project = receiptProjector(db, scope, policy, receiptReadSafety, maskedRead);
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
            ...receiptEvidence(db, scope, id, project, policy, receiptReadSafety, !historical, Boolean(raw) && !historical, maskedRead),
          };
        });
      }));
    },
  };
}

const cardVectorPageSize = 32;
const boundedCardVectorPageSize = 8;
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
  /** @typedef {{ phase: number, after: string, eligible: number, embedded: number,
   *   batchSize: number, partial: { consumed: number, eligible: number, embedded: number } | undefined,
   *   bytes: number, vectors: Vector[] | undefined }} Progress */
  // Resume only against the same read snapshot key. Writer transactions can
  // read their own changes without publishing them.
  /** @type {{ key: string, progress: Progress } | undefined} */
  let cache;

  /** @param {CallOptions} options */
  function vectorStop(options) {
    const expired = contextDeadline(options, monotonicMs);
    let stopped = false;
    return () => stopped ||= expired();
  }

  /** @param {Tx} tx @param {Scope} scope @param {string} after @param {string} model
   * @param {number} dimensions @param {number} limit @param {() => boolean} stopped */
  async function visibleVectorPage(tx, scope, after, model, dimensions, limit, stopped) {
    const { candidates, lastId, scanned } = await port(tx, scope.owner, {}, db => {
      const rows = db.prepare(`SELECT c.id, c.state, c.revision, c.body_revision,
          CAST(c.updated_at_us AS TEXT) AS sort_key, v.vector
        FROM cairn_document_cards c LEFT JOIN cairn_document_card_vectors v
          ON (v.owner_id, v.namespace_key, v.card_id) = (c.owner_id, c.namespace_key, c.id)
          AND v.model = ? AND v.text_version = ? AND v.content_hash = c.content_hash AND v.dimensions = ?
          AND c.state = 'active'
        WHERE c.owner_id = ? AND c.namespace_key = ? AND c.id > ?
        ORDER BY c.id LIMIT ?`);
      const candidates = [];
      let lastId = after, scanned = 0;
      for (const row of rows.iterate(model, DOCUMENT_CARD_SEARCH_TEXT_VERSION, dimensions, ...scopeKey(scope), after, limit)) {
        if (stopped()) break;
        const id = String(row.id);
        lastId = id;
        scanned++;
        if (row.state !== "active") continue;
        candidates.push({ scanned, ref: { type: /** @type {const} */ ("card"), namespace: scope.namespace, id },
          revision: Number(row.revision), bodyRevision: Number(row.body_revision),
          updatedAtUs: BigInt(String(row.sort_key)), bytes: row.vector });
      }
      return { candidates, lastId, scanned };
    });
    /** @template {{ref: {type: "card", namespace: Scope["namespace"], id: string}}} T @param {T[]} batch */
    async function visible(batch) {
      return batch.length && !stopped()
        ? (await visibleSqliteCardRows(loadCards, tx, scope, batch, stopped, true)).rows : [];
    }
    return { candidates, visible, lastId, scanned };
  }

  /** @param {CallOptions} options */
  function pageLimit(options) {
    return options.deadlineAtMs === undefined ? cardVectorPageSize : boundedCardVectorPageSize;
  }

  /** @param {Vector[] | undefined} vectors @param {CallOptions} options @returns {Progress} */
  function start(vectors, options) {
    return { phase: 0, after: "", eligible: 0, embedded: 0, bytes: 0, vectors,
      partial: undefined, batchSize: pageLimit(options) };
  }

  /** @param {Tx} tx @param {ContextReadSet} readSet @param {string} model @param {number} dimensions
   * @param {CallOptions} options @param {() => boolean} stopped @param {Progress} progress
   * @param {(vector: Vector) => void} [score] */
  async function advance(tx, { owner, namespaces }, model, dimensions, options, stopped, progress, score) {
    const limit = pageLimit(options);
    while (progress.phase < namespaces.length && !stopped()) {
      const { phase, after, partial } = progress;
      // The cursor can be inside a page. Count SQL rows, including inactive
      // gaps, so a resumed scan ends at the original coverage boundary.
      const consumed = partial?.consumed ?? 0;
      const remaining = limit - consumed;
      if (remaining === 0) {
        // The deadline landed after the last verdict on a full page.
        progress.partial = undefined;
        continue;
      }
      const scope = { owner, namespace: namespaces[phase] };
      const { candidates, visible, lastId, scanned } = await visibleVectorPage(tx, scope, after, model, dimensions, remaining, stopped);
      const interruptible = options.deadlineAtMs !== undefined || options.signal !== undefined;
      const rows = interruptible ? candidates : await visible(candidates);
      let finished = after, finishedRows = 0, eligible = 0;
      /** @type {Vector[]} */
      const page = [];
      /** @type {number | undefined} */ let nextSize;
      let nextBatch = 0, size = 0, batchLength = 0;
      /** @type {Set<typeof candidates[number]> | undefined} */
      let includedRows;
      for (const [i, row] of rows.entries()) {
        if (stopped()) break;
        if (interruptible && i === nextBatch) {
          size = nextSize ?? Math.min(progress.batchSize, limit);
          const batch = candidates.slice(i, i + size);
          const verdicts = await visible(batch);
          // An interrupted lookup can omit visible rows. Trust none of this batch.
          batchLength = batch.length;
          // Retry smaller until the first row passes its post-decode check.
          nextSize = Math.max(1, Math.floor(batchLength / 2));
          if (stopped()) break;
          includedRows = new Set(verdicts);
          nextBatch += batchLength;
        }
        const { ref: { id }, revision, bodyRevision, updatedAtUs, bytes } = row;
        const included = !interruptible || includedRows?.has(row);
        const usable = included && usableCardVector(bytes, dimensions);
        if (stopped()) break;
        finished = id;
        finishedRows = row.scanned;
        if (included) eligible++;
        if (usable) page.push({ ref: { type: "card", scope, id, revision, bodyRevision }, updatedAtUs, ...usable });
        if (interruptible) nextSize = i + 1 === nextBatch ? Math.min(limit, size * 2) : batchLength;
      }
      // Concurrent callers in the same read transaction may share progress.
      if (phase !== progress.phase || after !== progress.after || partial !== progress.partial) continue;
      const interrupted = stopped();
      if (options.signal?.aborted) return;
      // A sizing hint can survive a zero-work deadline without replacing a peer's checkpoint.
      if (nextSize !== undefined) progress.batchSize = nextSize;
      if (interrupted && finishedRows === 0) return;
      if (interrupted) {
        progress.partial = {
          consumed: consumed + finishedRows,
          eligible: partial?.eligible ?? progress.eligible,
          embedded: partial?.embedded ?? progress.embedded,
        };
      } else progress.partial = undefined;
      for (const row of page) {
        score?.(row);
        if (!progress.vectors) continue;
        progress.bytes += row.vector.byteLength + row.ref.id.length * 2 + 256;
        if (progress.bytes > maxCardVectorCacheBytes) progress.vectors = undefined;
        else progress.vectors.push(row);
      }
      progress.eligible += eligible;
      progress.embedded += page.length;
      if (interrupted) {
        progress.after = finished;
        return;
      }
      if (scanned < remaining) {
        progress.phase++;
        progress.after = "";
      } else progress.after = lastId;
      if (options.signal) await Promise.resolve();
    }
  }

  /** @param {Tx} tx @param {ContextReadSet} readSet @param {string} model @param {number} dimensions
   */
  function snapshotKey(tx, readSet, model, dimensions) {
    // The writer and reader have separate connections. The stamp covers both
    // our writer's commits and writes from other processes.
    return port(tx, readSet.owner, {}, db => {
      const epochs = contextEpochs(db, readSet);
      // A marker makes visibility depend on transient evidence. Never resume
      // either a successful or a failed qualification in another snapshot.
      if (epochs.marked) return null;
      return JSON.stringify([
        readSet.owner, readSet.namespaces, readSet.accessGenerations, model, dimensions,
        namespaceCardGenerations(db, readSet), epochs, db.prepare("PRAGMA data_version").get()?.data_version,
      ]);
    });
  }

  /** @param {Tx} tx @param {ContextReadSet} readSet @param {string} model @param {number} dimensions
   * @param {CallOptions} options @param {() => boolean} stopped */
  async function snapshot(tx, readSet, model, dimensions, options, stopped) {
    const key = await snapshotKey(tx, readSet, model, dimensions);
    const progress = key === null ? start([], options) : cache?.key === key ? cache.progress : (cache = { key, progress: start([], options) }).progress;
    await advance(tx, readSet, model, dimensions, options, stopped, progress);
    return progress;
  }

  /** @type {NonNullable<ContextReadStore["cardVector"]>} */
  async function cardVector(tx, readSet, query, model, depth, options) {
    const stopped = vectorStop(options);
    if (stopped()) return { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } };
    if (!Number.isSafeInteger(depth) || depth < 0) invalidInput();
    const coordinates = new Float32Array(query);
    const dimensions = coordinates.length, queryNorm = depth ? cardVectorNorm(coordinates) : 0;
    /** @type {Match[]} */
    const matches = [];

    /** @param {Vector} row */
    function match({ ref, updatedAtUs, vector, norm: vectorNorm }) {
      if (!depth || !queryNorm || !Number.isFinite(queryNorm)) return;
      let dot = 0;
      for (let i = 0; i < dimensions; i++) dot += coordinates[i] * vector[i];
      const distance = 1 - Math.max(-1, Math.min(1, dot / (queryNorm * vectorNorm)));
      return { ref, updatedAtUs, distance };
    }

    /** @param {Vector} row */
    function score(row) {
      const candidate = match(row);
      if (candidate) keepBest(matches, candidate, depth, cardVectorOrder);
    }

    async function ranked() {
      const interrupted = { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } };
      const pageSize = 512;
      /** @typedef {Awaited<ReturnType<typeof visibleVectorPage>>["visible"]} Proof */
      /** @typedef {{ref: {type: "card", namespace: Scope["namespace"], id: string}, match: Match}} Candidate */
      /** @type {Candidate[]} */
      const candidates = [];
      /** @type {Map<Scope["namespace"], Proof>} */
      const proofs = new Map();
      for (const namespace of readSet.namespaces) {
        const scope = { owner: readSet.owner, namespace };
        let after = "";
        while (!stopped()) {
          const page = await visibleVectorPage(tx, scope, after, model, dimensions, pageSize, stopped);
          if (stopped()) return interrupted;
          proofs.set(namespace, page.visible);
          const missing = [];
          for (const row of page.candidates) {
            if (stopped()) return interrupted;
            const usable = usableCardVector(row.bytes, dimensions);
            row.bytes = null;
            if (!usable) {
              missing.push(row);
              continue;
            }
            const { ref, revision, bodyRevision, updatedAtUs } = row;
            const result = match({ ref: { type: "card", scope, id: ref.id, revision, bodyRevision }, updatedAtUs, ...usable });
            if (result) candidates.push({ ref, match: result });
          }
          // A single visible gap invalidates the entire semantic channel.
          for (let i = 0; i < missing.length; i += cardVectorPageSize) {
            const visible = await page.visible(missing.slice(i, i + cardVectorPageSize));
            if (stopped()) return interrupted;
            // Report one gap. How many share a group depends on the hidden cards around them.
            if (visible.length) return { rows: [], coverage: { eligible: 1, embedded: 0, complete: false } };
          }
          if (page.scanned < pageSize) break;
          after = page.lastId;
        }
        if (stopped()) return interrupted;
      }

      candidates.sort((a, b) => cardVectorOrder(a.match, b.match));
      const rows = [];
      let offset = 0;
      while (rows.length < depth && offset < candidates.length) {
        if (stopped()) return interrupted;
        const batch = candidates.slice(offset, offset + depth - rows.length);
        offset += batch.length;
        const accepted = new Set();
        for (const [namespace, prove] of proofs) {
          const group = batch.filter(row => row.ref.namespace === namespace);
          if (!group.length) continue;
          const visible = await prove(group);
          if (stopped()) return interrupted;
          for (const row of visible) accepted.add(row);
        }
        for (const row of batch) {
          if (!accepted.has(row)) continue;
          const { ref, distance } = row.match;
          rows.push({ ref, distance });
        }
      }
      if (stopped()) return interrupted;
      return { rows, coverage: { eligible: rows.length, embedded: rows.length, complete: true } };
    }

    let kept;
    if (options.rankFirst && tx.readOnly && depth > 0) {
      const key = cache && await snapshotKey(tx, readSet, model, dimensions);
      // A walk from another snapshot can hold vectors of cards forgotten since then.
      if (cache && cache.key !== key) cache = undefined;
      kept = cache?.progress;
      if (!kept?.vectors || kept.phase !== readSet.namespaces.length) return ranked();
    }
    let progress = kept ?? (tx.readOnly ? await snapshot(tx, readSet, model, dimensions, options, stopped) : start(undefined, options));
    if (!tx.readOnly || (depth > 0 && progress.phase === readSet.namespaces.length && !progress.vectors)) {
      // Preserve streaming rank for writes and stores above the cache byte cap.
      progress = start(undefined, options);
      await advance(tx, readSet, model, dimensions, options, stopped, progress, score);
    } else if (depth && progress.phase === readSet.namespaces.length && progress.vectors) {
      for (const [i, vector] of progress.vectors.entries()) {
        if (stopped()) break;
        score(vector);
        if (i % 256 === 255 && options.signal) await Promise.resolve();
      }
    }
    if (progress.phase < readSet.namespaces.length || stopped()) {
      const { eligible, embedded } = progress.partial ?? progress;
      return { rows: [], coverage: { eligible, embedded, complete: false } };
    }
    const { eligible, embedded } = progress;
    matches.sort(cardVectorOrder);
    const rows = matches.map(({ ref, distance }) => ({ ref: { ...ref, scope: { ...ref.scope } }, distance }));
    return { rows, coverage: { eligible, embedded, complete: embedded === eligible } };
  }

  /** @param {Tx} tx @param {ContextReadSet} readSet
   * @param {Parameters<NonNullable<ContextReadStore["cardVectorsStoredForTarget"]>>[2]} options */
  async function probeTarget(tx, { owner, namespaces }, options) {
    if (!options?.target) throw new CoreError("invalid_input");
    const stopped = vectorStop(options);
    const { model, dimensions } = options.target;
    if (!tx.readOnly || !model || !dimensions || stopped()) return false;
    for (const namespace of namespaces) {
      const scope = { owner, namespace };
      let after = "";
      while (!stopped()) {
        const { candidates, visible, lastId, scanned } = await visibleVectorPage(tx, scope, after, model, dimensions, cardVectorPageSize, stopped);
        const rows = await visible(candidates);
        if (stopped()) return false;
        for (const { bytes } of rows) {
          if (stopped()) return false;
          if (usableCardVector(bytes, dimensions)) return !stopped();
        }
        after = lastId;
        if (scanned < cardVectorPageSize) break;
        if (options.signal) await Promise.resolve();
      }
    }
    return false;
  }

  return {
    cardVector,
    /** @type {NonNullable<ContextReadStore["cardVectorsStoredForTarget"]>} */
    async cardVectorsStoredForTarget(tx, readSet, options) {
      if (!options?.target) throw new CoreError("invalid_input");
      const { model, dimensions } = options.target;
      const stopped = vectorStop(options);
      if (!tx.readOnly || !model || !dimensions || stopped()) return false;
      const { phase, eligible, embedded } = await snapshot(tx, readSet, model, dimensions, options, stopped);
      return phase === readSet.namespaces.length && eligible > 0 && embedded === eligible && !stopped();
    },
    /** @type {NonNullable<ContextReadStore["cardVectorsStored"]>} */
    async cardVectorsStored(tx, readSet, options) {
      if (options.target) return probeTarget(tx, readSet, { ...options, target: options.target });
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
    clear() { cache = undefined; },
  };
}
