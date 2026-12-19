import { canonicalKey, COMPACT_RRF_PRESETS, compareUtf8, CoreError, createBM25, rankScores } from "@cairn-ink/core";
import { DOCUMENT_CARD_SEARCH_TEXT_VERSION, documentCardSearchText, visibleDocumentCardRows } from "@cairn-ink/core/routing";
import { cardEmbedding, screenCardEmbeddingRows } from "./document-cards.mjs";
import { cosineDistance } from "./cosine.mjs";
import { createReceiptReadSafety } from "./receipt-read-safety.mjs";
import { readEmbedding, validateLimit } from "./validation.mjs";

/** @import { ContextEvidenceRow, ContextIndexObservation, ContextReadSelection, ContextReadSet, ContextReadStore,
  ContextCardRef, ContextMemoryRef, Counters, DocumentCardStore, InspectReceipt, ItemRef, Scope, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @import { Policy } from "./receipt-read-safety.mjs" */
/** @import { Entry, State } from "./unit-of-work.mjs" */
/** @import { CardEntry } from "./unit-of-work.mjs" */
/** @typedef {ReturnType<typeof createReceiptReadSafety>["receiptReadSafety"]} ReceiptReadSafety */
/** @typedef {{ ref: ItemRef, qualified: ContextMemoryRef | ContextCardRef, text: string }} Document */
/** @typedef {{ binding: string, index: ReturnType<typeof createBM25<Document>>, cardIndex?: ReturnType<typeof createBM25<Document>>,
 * ids: ReadonlySet<string>, observation: ContextIndexObservation }} Publication */

const MAX_PROJECTIONS = 8;
const RECEIPT_LIMIT = 16;

/** @param {State} state @param {ContextReadSet} readSet @param {ContextReadSelection} selection @param {boolean} cards */
function canonicalBinding(state, readSet, { types }, cards) {
  const memory = types.includes("memory");
  // Keep other index invalidations while binding card writes only within the read set.
  let nonCardRevision = state.indexRevision;
  if (cards) for (const generation of state.cardGenerations.values()) nonCardRevision -= generation;
  return JSON.stringify(readSet.namespaces.map(namespace => {
    if (!memory && !cards) return [namespace];
    const facts = [...state.facts.values()].filter(({ fact }) => (fact.namespace ?? null) === namespace);
    return [namespace, state.contextEpochs.get(namespace) ?? 1, facts.at(-1)?.epoch.toString() ?? "0",
      ...(cards ? [nonCardRevision, state.cardGenerations.get(namespace) ?? 0] : [])];
  }));
}

/** @param {State} state @param {ContextReadSet} readSet @param {ContextReadSelection} selection
 * @param {ReturnType<typeof import("./fact-match.mjs").createFactMatcher>} matchFacts */
async function documentsFor(state, readSet, selection, matchFacts) {
  if (!selection.types.includes("memory")) return [];
  const delivery = matchFacts.delivery?.(state, readSet.owner);
  /** @type {Document[]} */
  const result = [];
  for (const namespace of readSet.namespaces) {
    const scope = { owner: readSet.owner, namespace };
    const policy = matchFacts(state.facts, scope, state.forgottenSources);
    for (const entry of state.rows.get(namespace)?.values() ?? []) {
      if (!eligible(entry, selection.intent, policy) || (delivery && await delivery.hides(entry))) continue;
      const { row } = entry;
      result.push({ ref: { type: "memory", namespace, id: row.id },
        qualified: { type: "memory", scope, id: row.id, revision: row.revision }, text: row.text });
    }
  }
  return result;
}

/** @param {Scope} scope @param {string} id @param {CardEntry} entry @returns {ContextCardRef} */
function cardRef(scope, id, { revision, bodyRevision }) {
  return { type: "card", scope, id, revision, bodyRevision };
}

/** @param {Entry} entry @param {ContextReadSelection["intent"]} intent
 * @param {ReturnType<ReturnType<typeof import("./fact-match.mjs").createFactMatcher>>} policy */
function eligible(entry, intent, policy) {
  return (intent === "history" || !entry.row.historical) && !policy.hides(entry);
}

/** @param {State} state @param {Scope} scope @param {Entry} entry
 * @param {Policy} policy @param {ReceiptReadSafety} receiptReadSafety @param {number} [scanLimit] */
async function receiptEvidence(state, scope, entry, policy, receiptReadSafety, scanLimit = Infinity) {
  const ordered = [...entry.receipts].sort((a, b) =>
    (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0) || compareUtf8(a.id ?? "", b.id ?? ""));
  /** @type {InspectReceipt[]} */
  const receipts = [];
  let examined = 0;
  for (const receipt of ordered) {
    if (examined === scanLimit) break;
    examined++;
    const safe = await receiptReadSafety(state, scope, receipt, entry.receiptKeys?.get(receipt), policy);
    if (!safe) continue;
    if (receipts.length === RECEIPT_LIMIT) break;
    receipts.push(safe);
  }
  const exhausted = examined > RECEIPT_LIMIT;
  const withheld = examined - receipts.length;
  /** @type {import("@cairn-ink/core/ports").ContextReceiptCoverage} */
  const receiptCoverage = { status: exhausted || withheld ? "budget_exhausted" : "complete",
    included: receipts.length, omitted: exhausted ? null : withheld };
  return { receipts, receiptCoverage };
}

/** @param {State} state @param {ContextMemoryRef} ref @param {Policy} policy
 * @param {ReceiptReadSafety} receiptReadSafety */
export async function currentMemoryReceipts(state, { scope, id }, policy, receiptReadSafety) {
  const entry = state.rows.get(scope.namespace)?.get(id);
  if (!entry || !eligible(entry, "current", policy)) return [];
  // Keep the physical scan bound for Raw and Card lineage qualification.
  return (await receiptEvidence(state, scope, entry, policy, receiptReadSafety, RECEIPT_LIMIT + 1)).receipts;
}

/** @param {ContextReadSet} readSet @param {ContextReadSelection} selection */
function projectionKey(readSet, { types, intent }) {
  return JSON.stringify([readSet.owner, readSet.namespaces, types, intent]);
}

/** @param {ReturnType<typeof import("./unit-of-work.mjs").createUnitOfWork>} work
 * @param {ReturnType<typeof import("./fact-match.mjs").createFactMatcher>} matchFacts
 * @param {import("./privacy.mjs").RingKeys} ringKeys
 * @param {import("./document-cards.mjs").CardEmbeddingWithholding} readWithholding
 * @param {ReturnType<typeof import("./raw.mjs").createRawPorts>} [archive]
 * @param {DocumentCardStore<StoredDocumentCardRecord>} [documentCards]
 * @param {ReturnType<typeof import("./context-raw-read.mjs").createContextRawEvidence>} [enrichEvidence]
 * @param {ReceiptReadSafety} [receiptReadSafety]
 * @returns {ContextReadStore} */
export function createContextReadStore({ port, uow, enableContextEpochs, readTokenIdentity, identityForFind }, matchFacts, ringKeys,
  readWithholding, archive, documentCards, enrichEvidence,
  receiptReadSafety = createReceiptReadSafety(ringKeys, archive?.receiptSourcesVisible).receiptReadSafety) {
  enableContextEpochs();
  const loadCardInputs = documentCards?.visibilityInputs?.bind(documentCards);
  /** @param {ContextReadSelection} selection */
  const readsCards = ({ types }) => !!loadCardInputs && types.includes("card");
  /** @type {Map<string, Publication>} */
  const projections = new Map();
  /** @type {WeakMap<Tx, Map<string, Publication | undefined>>} */
  const observations = new WeakMap();
  let incarnation = 0;

  /** @param {State} state @param {Tx} tx @param {ContextReadSet} readSet @param {ContextReadSelection} selection */
  async function observed(state, tx, readSet, selection) {
    const key = projectionKey(readSet, selection);
    let selections = observations.get(tx);
    if (!selections) observations.set(tx, selections = new Map());
    if (!selections.has(key)) {
      const current = projections.get(key);
      selections.set(key, current?.binding === canonicalBinding(state, readSet, selection, readsCards(selection)) ? current : undefined);
    }
    const publication = selections.get(key);
    if (publication && matchFacts.delivery?.(state, readSet.owner)) {
      // Keys and ancestor facts may change without a local revision change.
      const { documents } = await collect(tx, state, readSet, selection);
      if (documents.length !== publication.ids.size ||
          documents.some(doc => !publication.ids.has(canonicalKey(doc)))) return;
    }
    return publication;
  }

  /** @param {Tx} tx @param {State} state @param {ContextReadSet} readSet @param {boolean} [forVectors] */
  async function visibleCards(tx, state, readSet, forVectors = false) {
    if (!loadCardInputs) return [];
    const documents = await Promise.all(readSet.namespaces.map(async namespace => {
      const scope = { owner: readSet.owner, namespace };
      const cards = [...(state.documentCards.get(namespace) ?? [])].flatMap(([id, entry]) => entry.card ? [{
        ref: { type: /** @type {const} */ ("card"), namespace, id }, qualified: cardRef(scope, id, entry), card: entry.card, entry,
      }] : []);
      const inputs = await loadCardInputs(tx, scope, cards.map(({ ref }) => ref));
      const byId = new Map(cards.map(({ ref }, i) => [ref.id, inputs[i]]));
      const { rows } = await visibleDocumentCardRows(cards, ref => byId.get(ref.id) ?? null, forVectors && tx.readOnly);
      return forVectors ? screenCardEmbeddingRows(tx, state, scope, rows, readWithholding) : rows;
    }));
    return documents.flat();
  }

  /** @param {State} state @param {Scope} scope @param {CardEntry | undefined} entry
   * @param {ContextReadSelection["intent"]} intent @returns {ContextEvidenceRow | null} */
  function cardEvidence(state, scope, entry, intent) {
    const card = entry?.card;
    if (!entry || !card || card.scope.owner !== scope.owner || card.scope.namespace !== scope.namespace) return null;
    const memoryRows = state.rows.get(scope.namespace);
    const policy = matchFacts(state.facts, scope, state.forgottenSources);
    const triggerMemoryRefs = card.sourceMemories.flatMap(({ id, revision }) => {
      const memory = memoryRows?.get(id);
      return memory && eligible(memory, intent, policy)
        ? [{ type: /** @type {const} */ ("memory"), scope, id, revision }] : [];
    });
    return { type: "card", lineageStamp: null, item: {
      type: "card", ref: cardRef(scope, card.id, entry), title: card.title ?? "", body: card.body,
      origin: card.origin ?? "router", state: "active", triggerMemoryRefs,
      bindings: [], support: {}, qualification: {}, provenance: {},
    } };
  }

  /** @param {Tx} tx @param {State} state @param {ContextReadSet} readSet @param {ContextReadSelection} selection */
  async function collect(tx, state, readSet, selection) {
    const memories = await documentsFor(state, readSet, selection, matchFacts);
    const cards = readsCards(selection) ? (await visibleCards(tx, state, readSet)).map(({ ref, qualified, card }) => ({
      ref, qualified, text: documentCardSearchText(card),
    })) : [];
    return { memories, cards, documents: [...memories, ...cards] };
  }

  return {
    maintenanceAvailable: true,
    identity: readTokenIdentity,
    identityForFind,
    async prepareLexical(readSet, selection, { signal }) {
      return uow.run(readSet.owner, { readOnly: true }, tx => port(tx, readSet, false, async state => {
        if (signal?.aborted) throw new CoreError("index_unavailable");
        const key = projectionKey(readSet, selection);
        const binding = canonicalBinding(state, readSet, selection, readsCards(selection));
        const prior = projections.get(key);
        /** @type {Counters} */
        const idle = { canonicalRows: 0, sidecarRows: 0, textRows: 0, textUnits: 0, transformed: 0, removed: 0 };
        if (prior?.binding === binding && !matchFacts.delivery?.(state, readSet.owner)) return idle;

        const { documents, memories, cards } = await collect(tx, state, readSet, selection);
        if (signal?.aborted) throw new CoreError("index_unavailable");
        if (prior?.binding === binding && documents.length === prior.ids.size &&
            documents.every(doc => prior.ids.has(canonicalKey(doc)))) return idle;
        const byType = Object.fromEntries(selection.types.map(type => {
          const count = type === "memory" ? memories.length : cards.length;
          return [type, { eligible: count, indexed: count }];
        }));
        const previous = prior?.observation.maintenance.progress?.sequence ?? 0;
        const sequence = previous + 1;
        const phase = selection.types.includes("card") ? 4 : 1;
        const progress = { phase, checkpoint: sequence, sequence, baseSequence: previous };
        /** @type {ContextIndexObservation} */
        const observation = { indexState: JSON.stringify([binding, sequence, progress.checkpoint, ++incarnation]),
          ready: true, byType, maintenance: {
            available: true, state: "ready", buildState: prior ? "ready" : "rebuilt", reason: prior ? null : "missing", progress,
          } };
        if (!prior && projections.size >= MAX_PROJECTIONS) {
          const oldest = projections.keys().next().value;
          if (oldest !== undefined) projections.delete(oldest);
        }
        const ids = new Set(documents.map(canonicalKey));
        projections.set(key, { binding, index: createBM25(memories, COMPACT_RRF_PRESETS["rrf-k60-d64-compact"].depth),
          ...(cards.length && { cardIndex: createBM25(cards) }), ids, observation });
        return {
          canonicalRows: documents.length,
          sidecarRows: prior?.ids.size ?? 0,
          textRows: documents.length,
          textUnits: documents.reduce((sum, { text }) => sum + text.length, 0),
          transformed: documents.length,
          removed: prior ? [...prior.ids].filter(id => !ids.has(id)).length : 0,
        };
      }));
    },
    async observeIndex(tx, readSet, selection) {
      return port(tx, readSet, false, async state => structuredClone((await observed(state, tx, readSet, selection))?.observation ?? {
        indexState: "", ready: false, byType: {}, maintenance: {
          available: true, state: "rebuilding", buildState: "rebuilding", reason: null, progress: null,
        },
      }));
    },
    async lexical(tx, readSet, selection, query, depth, { signal }) {
      return port(tx, readSet, false, async state => {
        const publication = await observed(state, tx, readSet, selection);
        if (!publication || signal?.aborted) throw new CoreError("index_unavailable");
        const memories = publication.index.searchWithCount(query, depth);
        const cards = publication.cardIndex?.searchWithCount(query, depth);
        const rows = cards ? rankScores([...memories.rows, ...cards.rows]).slice(0, depth) : memories.rows;
        return structuredClone({ rows: rows.map(({ qualified: ref, score }) => ({ ref, score })),
          matched: memories.matched + (cards?.matched ?? 0) });
      });
    },
    ...(loadCardInputs && {
      /** @type {NonNullable<ContextReadStore["cardVectorsStored"]>} */
      async cardVectorsStored(tx, readSet, { signal }) {
        return port(tx, readSet, false, state => {
          for (const namespace of readSet.namespaces) {
            for (const { card, embedding, embeddings } of state.documentCards.get(namespace)?.values() ?? []) {
              if (signal?.aborted) return false;
              if (!card) continue;
              if (embedding?.textVersion === DOCUMENT_CARD_SEARCH_TEXT_VERSION && embedding.contentHash === card.contentHash) return true;
              for (const vector of embeddings?.values() ?? []) {
                if (signal?.aborted) return false;
                if (vector.textVersion === DOCUMENT_CARD_SEARCH_TEXT_VERSION && vector.contentHash === card.contentHash) return true;
              }
            }
          }
          return false;
        });
      },
      /** @type {NonNullable<ContextReadStore["cardVector"]>} */
      async cardVector(tx, readSet, query, model, depth, { signal }) {
        validateLimit(depth);
        const queryVector = readEmbedding(query);
        if (typeof model !== "string" || !model) throw new CoreError("invalid_input");
        return port(tx, readSet, false, async state => {
          if (signal?.aborted) throw new CoreError("index_unavailable");
          const visible = await visibleCards(tx, state, readSet, true);
          if (signal?.aborted) throw new CoreError("index_unavailable");
          const rows = [];
          for (const { qualified: ref, card, entry } of visible) {
            const embedding = cardEmbedding(entry, model);
            const { updatedAtUs, createdAtMs } = entry;
            if (embedding?.textVersion !== DOCUMENT_CARD_SEARCH_TEXT_VERSION ||
                embedding.contentHash !== card.contentHash || embedding.vector.length !== queryVector.length) continue;
            rows.push({ ref, distance: cosineDistance(queryVector, embedding.vector) ?? 1,
              updatedAtUs: updatedAtUs ?? BigInt(createdAtMs) * 1000n });
          }
          rows.sort((a, b) => a.distance - b.distance ||
            (a.updatedAtUs === b.updatedAtUs ? compareUtf8(b.ref.id, a.ref.id) : a.updatedAtUs > b.updatedAtUs ? -1 : 1));
          const eligible = visible.length;
          const embedded = rows.length;
          return { rows: rows.slice(0, depth).map(({ ref, distance }) => ({ ref, distance })),
            coverage: { eligible, embedded, complete: embedded === eligible } };
        });
      },
    }),
    async snapshotState(tx, readSet, types) {
      return port(tx, readSet, false, state => readSet.namespaces.map(namespace => ({
        memory: state.contextEpochs.get(namespace) ?? 1,
        ...(types.includes("card") && { card: loadCardInputs ? state.cardGenerations.get(namespace) ?? 0 : 1 }),
      })));
    },
    async evidence(tx, readSet, refs, intent) {
      return port(tx, readSet, false, async state => {
        if (refs.some(({ scope }) => scope.owner !== readSet.owner || !readSet.namespaces.includes(scope.namespace))) {
          throw new CoreError("authority_required");
        }
        /** @type {(ContextEvidenceRow | null)[]} */
        const rows = [];
        const delivery = matchFacts.delivery?.(state, readSet.owner);
        const request = archive?.createRawReadRequest(readSet.owner);
        /** @type {ReceiptReadSafety} */
        const readReceipt = (state, scope, receipt, key, policy) =>
          receiptReadSafety(state, scope, receipt, key, policy, { request });
        for (const ref of refs) {
          const { scope, id, type } = ref;
          if (type === "card") {
            const card = loadCardInputs && await documentCards?.get(tx, scope, id);
            rows.push(card
              ? cardEvidence(state, scope, state.documentCards.get(scope.namespace)?.get(id), intent) : null);
            continue;
          }
          const entry = state.rows.get(scope.namespace)?.get(id);
          const policy = matchFacts(state.facts, scope, state.forgottenSources);
          if (!entry || !eligible(entry, intent, policy) || (delivery && await delivery.hides(entry))) {
            rows.push(null);
            continue;
          }
          const { revision, text, historical, kind, confidence, origin } = entry.row;
          rows.push({
            type: "memory", ref: { type: "memory", scope, id, revision }, text,
            metadata: {
              state: historical ? "historical" : "active", reviewState: "none", filing: { status: "unfiled" },
              kind, confidence, origin,
            },
            qualification: null,
            attribution: { status: "unassessed", commitment: "unknown" },
            sourceAccess: historical ? "unavailable-for-noncurrent-memory" : "available",
            ...await receiptEvidence(state, scope, entry, policy, readReceipt),
          });
        }
        return structuredClone(enrichEvidence && request ? await enrichEvidence(state, request, rows) : rows);
      });
    },
  };
}
