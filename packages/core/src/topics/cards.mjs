import { CoreError, isCoreError } from '../errors.mjs';
import { documentCardVisible } from '../routing/visibility.mjs';
import { compareUtf8 } from '../utf8.mjs';
import { CLASSIFICATION_CATALOG_LIMIT, isClassificationCatalogLimit, readClassificationCatalog } from './catalog.mjs';
import { classifyPlacement } from './classify.mjs';

/** @import { ErrorCode } from '../errors.mjs' */
/** @import { ItemRef, Scope, StoredDocumentCardRecord, TopicCardGuard, TopicCardPlacementGuard, TopicStore, Tx } from '../ports/index.d.ts' */
/** @import { DocumentCardMemoryStates } from '../routing/visibility.mjs' */
/** @import { PlacePendingCardsBatchOptions, PlacePendingCardsOptions, PlacePendingCardsResult } from './cards.mjs' */
/** @typedef {Awaited<ReturnType<TopicStore['pendingCards']>>[number]} PendingCard */

/** @param {StoredDocumentCardRecord} card @param {DocumentCardMemoryStates | undefined} states
 * @param {PendingCard['titleSources']} titleSources */
function sourceEvidence(card, states, titleSources) {
  /** @type {(a: StoredDocumentCardRecord['sourceMemories'][number], b: StoredDocumentCardRecord['sourceMemories'][number]) => number} */
  const byId = (a, b) => compareUtf8(a.id, b.id) || a.revision - b.revision;
  const sources = [...card.sourceMemories].sort(byId).map(({ id, revision }) => {
    const state = states?.get(id);
    return [id, revision, state?.status, state && 'revision' in state
      ? [state.revision, [...state.correctedRevisions].sort((a, b) => a - b), state.unresolvedCorrection === true]
      : null];
  });
  const titles = titleSources && [...titleSources].sort(byId).map(({ id, revision }) => [id, revision]);
  return JSON.stringify([sources, titles]);
}

/** @param {PlacePendingCardsBatchOptions} options @returns {Promise<PlacePendingCardsResult>} */
export function placePendingCardsBatch(options) {
  return runPendingCards(options, async (snapshot, catalog, controls, _indexRevision, _owner, allowNewTopics) => {
    const cards = snapshot.cards.map(({ topicHints, ...card }) => ({
      ...card, ...(topicHints && { topicHints: topicHints.slice(0, 3) }),
    }));
    const proposal = await options.classify({ cards }, catalog, controls);
    return allowNewTopics ? proposal : { items: proposal.items.map(({ newL1, ...item }) => item) };
  });
}

/** @param {PlacePendingCardsOptions} options @returns {Promise<PlacePendingCardsResult>} */
export async function placePendingCards({ model, gate, deadline, signal, onDiagnostic, ...options }) {
  if (typeof gate?.assertOpen !== 'function') throw new CoreError('invalid_input');
  return runPendingCards(options, async ({ cards }, catalog, { validateFresh }, indexRevision, owner, allowNewTopics) => {
    // Classification uses batch-local IDs, so card IDs have no effect on validation or token sizing.
    const memories = cards.map(({ content, topicHints }, index) => ({
      id: String(index), revision: 1, kind: /** @type {const} */ ('context'), content,
      ...(topicHints && { topicHints }),
    }));
    const { proposal } = await classifyPlacement({
      model, snapshot: { memories, indexRevision }, catalog, allowNewTopics,
      validateFresh, gate, deadline, owner, signal, onDiagnostic,
    });
    return { items: proposal.items.map(({ memoryId, ...item }) => ({ cardId: cards[Number(memoryId)].cardId, ...item })) };
  });
}

/**
 * @param {Omit<PlacePendingCardsBatchOptions, 'classify'>} options
 * @param {(...args: [...Parameters<PlacePendingCardsBatchOptions['classify']>, number, Scope['owner'], boolean]) =>
 *   ReturnType<PlacePendingCardsBatchOptions['classify']>} classify
 * @returns {Promise<PlacePendingCardsResult>}
 */
async function runPendingCards({
  uow, scope: { owner, namespace }, placement, documentCards, fence, catalogLimit = CLASSIFICATION_CATALOG_LIMIT,
}, classify) {
  if (!isClassificationCatalogLimit(catalogLimit)) throw new CoreError('invalid_input');
  const scope = { owner, namespace };
  /** @param {Tx} tx @param {readonly TopicCardGuard[]} guards */
  async function readCards(tx, guards) {
    /** @type {StoredDocumentCardRecord[]} */
    const cards = [];
    for (const { cardId, contentHash } of guards) {
      const card = await documentCards.get(tx, scope, cardId);
      if (card?.id === cardId && card.contentHash === contentHash) cards.push(card);
    }
    return cards;
  }

  /** @param {readonly TopicCardGuard[]} guards */
  const cardRefs = guards => guards.map(({ cardId: id }) => /** @type {ItemRef} */ ({ type: 'card', id, namespace }));

  /** @param {Tx} tx @param {readonly TopicCardGuard[]} guards @param {readonly StoredDocumentCardRecord[]} cards */
  async function visibleSources(tx, guards, cards) {
    /** @type {Map<string, DocumentCardMemoryStates | undefined>} */
    const visible = new Map();
    const refs = cardRefs(guards);
    const fenced = cards.length
      ? await fence.assertVisible(tx, { owner, namespaces: [namespace] },
        cards.map(({ id }) => ({ type: 'card', id, namespace })))
      : [];
    const shown = new Set(fenced.filter((ref) => ref.type === 'card' && ref.namespace === namespace).map(({ id }) => id));
    const candidates = refs.filter(({ id }) => shown.has(id));
    const inputs = candidates.length
      ? await documentCards.visibilityInputs?.(tx, scope, candidates, { requireRaw: false })
      : undefined;
    const skipped = await transientCards(tx, refs.filter(({ id }) => !shown.has(id)));
    for (const [i, ref] of candidates.entries()) {
      const input = inputs?.[i];
      if (!input || input.card.id !== ref.id || input.card.scope.namespace !== ref.namespace) continue;
      const verdict = await documentCardVisible({ ...input, requestedScope: scope });
      if (verdict.disposition === 'masked-only' || verdict.disposition === 'unavailable') skipped.add(ref.id);
      else if (verdict.visible) visible.set(ref.id, input.memoryStates);
    }
    return { visible, skipped };
  }

  /** @param {Tx} tx @param {readonly ItemRef[]} refs */
  async function transientCards(tx, refs) {
    const skipped = new Set();
    if (!refs.length || !documentCards.visibilityInputs) return skipped;
    try {
      if (!await documentCards.hasMaskedCardFacts?.(tx, scope, refs)) return skipped;
      const inputs = await documentCards.visibilityInputs(tx, scope, refs, { requireRaw: false });
      for (const [i, ref] of refs.entries()) {
        const input = inputs?.[i];
        if (input?.card.id !== ref.id || input.card.scope.namespace !== ref.namespace ||
            (!input.sourceDisposition && !input.maskedTextKeys)) continue;
        const { disposition } = await documentCardVisible({ ...input, requestedScope: scope });
        if (disposition === 'masked-only' || disposition === 'unavailable') skipped.add(ref.id);
      }
    } catch {
      // Unavailable supplemental evidence leaves these cards pending.
      return new Set(refs.map(({ id }) => id));
    }
    return skipped;
  }

  /** @param {readonly TopicCardPlacementGuard[]} guards @param {ErrorCode} code
   * @param {{ error: unknown }} [itemFailure] */
  async function markFailed(guards, code, itemFailure) {
    await uow.run(owner, {}, async (tx) => {
      if (itemFailure) itemFailure.error = undefined;
      let step = 'items';
      try {
        const cards = await readCards(tx, guards);
        step = 'prepare';
        const ids = new Set(cards.map(({ id }) => id));
        const current = guards.filter(({ cardId }) => ids.has(cardId));
        const skipped = await transientCards(tx, cardRefs(current));
        const eligible = current.filter(({ cardId }) => !skipped.has(cardId));
        if (eligible.length) {
          step = 'items';
          await placement.markCardsFailed(tx, scope, eligible.map(({ cardId }) => cardId), code, eligible);
        }
      } catch (error) {
        if (itemFailure && step === 'items') itemFailure.error = error;
        throw error;
      }
    });
  }

  /** @param {Tx} tx */
  const readPending = tx => placement.pendingCards(tx, scope, { limit: 5, includeTitleSources: true, includeOfferState: true });

  /** @type {PendingCard[]} */
  let picked = [];
  /** @type {Set<string> | undefined} */
  let visibleIds;
  const snapshotRead = { step: /** @type {'transaction' | 'pending' | 'catalog' | 'items'} */ ('transaction') };
  /** @param {Tx} tx */
  async function readBatch(tx) {
    snapshotRead.step = 'pending';
    const pending = await readPending(tx);
    snapshotRead.step = 'transaction';
    if (!pending.length) return null;
    picked = pending;
    visibleIds = undefined;
    snapshotRead.step = 'catalog';
    const { indexRevision, catalogView } = await readClassificationCatalog(placement, tx, scope, catalogLimit);
    snapshotRead.step = 'items';
    const cards = await readCards(tx, pending);
    const { visible, skipped } = await visibleSources(tx, pending, cards);
    visibleIds = new Set(visible.keys());
    const shownL1 = new Set(catalogView.map.filter(({ moc }) => moc.level === 'L1').map(({ moc }) => moc.id));
    /** @type {Map<string, string[]>} */
    const topicsByMemory = new Map();
    /** @type {Parameters<PlacePendingCardsBatchOptions['classify']>[0]} */
    const snapshot = { cards: [] };
    /** @type {TopicCardPlacementGuard[]} */
    const hidden = [];
    /** @type {TopicCardPlacementGuard[]} */
    const guards = [];
    const pendingById = new Map(pending.map(card => [card.cardId, card]));
    /** @type {Map<string, string>} */
    const sources = new Map();
    let allowNewTopics = true;
    for (const card of cards) {
      const { id: cardId, contentHash, title, body, sourceMemories } = card;
      const { offerState, titleSources } = pendingById.get(cardId) ?? {};
      const guard = { cardId, contentHash, ...(offerState !== undefined && { offerState }) };
      if (skipped.has(cardId)) continue;
      if (!visible.has(cardId)) {
        hidden.push(guard);
        continue;
      }
      const memoryStates = visible.get(cardId);
      /** @type {Map<string, number>} */
      const counts = new Map();
      const counted = new Set();
      for (const { id, revision } of sourceMemories) {
        const source = memoryStates?.get(id);
        if (source?.status !== 'visible' || source.revision !== revision || counted.has(id)) continue;
        counted.add(id);
        let topics = topicsByMemory.get(id);
        if (topics === undefined) {
          topics = [...new Set(await placement.forMemory(tx, scope, id))].filter((id) => shownL1.has(id));
          topicsByMemory.set(id, topics);
        }
        for (const topicId of topics) counts.set(topicId, (counts.get(topicId) ?? 0) + 1);
      }
      allowNewTopics &&= (titleSources?.length ?? counted.size) > 0;
      sources.set(cardId, sourceEvidence(card, memoryStates, titleSources));
      const topicHints = [...counts].sort(([a, aCount], [b, bCount]) => bCount - aCount || compareUtf8(a, b))
        .map(([id]) => id);
      snapshot.cards.push({ cardId, contentHash, content: title + '\n\n' + body,
        ...(topicHints.length && { topicHints }) });
      guards.push(guard);
    }
    snapshotRead.step = 'transaction';
    return { snapshot, catalogView: { ...catalogView, mapExhausted: allowNewTopics && catalogView.mapExhausted },
      hidden, allowNewTopics, sources,
      basedOn: { indexRevision, cards: guards } };
  }

  /** @param {unknown} error @param {'snapshot' | 'pre_model'} phase @param {boolean} perItem
   * @returns {Promise<PlacePendingCardsResult>} */
  async function failBeforeModel(error, phase, perItem) {
    if (!isCoreError(error)) throw error;
    const { code, kind, retryable } = error;
    const failure = { status: /** @type {const} */ ('failed'), phase, error: { code, retryable } };
    if (kind === 'retryable' || kind === 'paused' || code === 'revision_conflict' || code === 'commit_outcome_unknown') {
      return failure;
    }
    if (perItem && (kind === 'internal' || kind === 'invalid_input')) {
      const cards = picked.map(({ cardId, contentHash, offerState }) =>
        ({ cardId, contentHash, ...(offerState !== undefined && { offerState }) }));
      if (cards.length > 1) {
        const ids = visibleIds;
        if (ids) {
          const confirmed = cards.filter(({ cardId }) => ids.has(cardId));
          if (confirmed.length) return { ...failure, blame: 'batch', cards: confirmed };
        } else {
          try {
            const masked = await uow.run(owner, { readOnly: true },
              async tx => documentCards.hasMaskedCardFacts?.(tx, scope, cardRefs(picked)) ?? false);
            if (masked === false) return { ...failure, blame: 'batch', cards };
          } catch {
            // Without a reliable mask check, withhold the whole pick.
          }
        }
      }
      if (cards.length === 1) {
        try {
          await uow.run(owner, {}, tx => placement.markCardsFailed(tx, scope, [cards[0].cardId], code, cards, { guardsOnly: true }));
          return { ...failure, receipt: true };
        } catch {
          // A failed receipt write cannot replace the original error.
        }
      }
    }
    return { ...failure, blame: 'none' };
  }

  let batch;
  try {
    batch = await uow.run(owner, { readOnly: true }, readBatch);
  } catch (error) {
    return failBeforeModel(error, 'snapshot', snapshotRead.step === 'items');
  }
  if (!batch) return { status: 'idle' };

  const { snapshot, catalogView, hidden, basedOn, allowNewTopics, sources } = batch;
  if (hidden.length) {
    const itemFailure = { error: /** @type {unknown} */ (undefined) };
    try {
      await markFailed(hidden, 'source_excluded', itemFailure);
    } catch (error) {
      return failBeforeModel(error, 'pre_model', error === itemFailure.error);
    }
  }
  if (!snapshot.cards.length) return { status: 'idle' };

  /** @param {Tx} tx @param {Awaited<ReturnType<typeof readCards>>} cards
   * @param {Awaited<ReturnType<typeof visibleSources>>["visible"]} visible */
  async function indexIsStale(tx, cards, visible) {
    const page = await placement.catalog(tx, scope, { cursor: null, limit: 1 });
    if (page.indexRevision !== basedOn.indexRevision) return true;
    if (!page.ownerMarked) return false;
    const pending = await readPending(tx);
    const byId = new Map(pending.map(row => [row.cardId, row]));
    if (cards.some(card => {
      const row = byId.get(card.id);
      return row?.contentHash !== card.contentHash ||
        sourceEvidence(card, visible.get(card.id), row.titleSources) !== sources.get(card.id);
    })) return true;
    const current = await readClassificationCatalog(placement, tx, scope, catalogLimit);
    return JSON.stringify(current.catalogView.map) !== JSON.stringify(catalogView.map);
  }

  let hashesChanged = false;
  /** @type {TopicCardPlacementGuard[]} */
  let newlyExcluded = [];
  let transientConflict = false;
  const transientFreshnessErrors = new WeakSet();
  const staleBatchErrors = new WeakSet();
  const applyConflicts = new WeakSet();
  const validateFresh = async () => {
    const conflict = await uow.run(owner, { readOnly: true }, async (tx) => {
      const cards = await readCards(tx, basedOn.cards);
      hashesChanged ||= cards.length !== basedOn.cards.length;
      const { visible, skipped } = await visibleSources(tx, basedOn.cards, cards);
      transientConflict = skipped.size > 0;
      const excluded = new Set(cards.filter(({ id }) => !visible.has(id) && !skipped.has(id)).map(({ id }) => id));
      newlyExcluded = basedOn.cards.filter(({ cardId }) => excluded.has(cardId));
      if (cards.length !== basedOn.cards.length || newlyExcluded.length || transientConflict) return 'revision_conflict';
      return await indexIsStale(tx, cards, visible) ? 'topic_index_moved' : null;
    });
    if (conflict) {
      const error = new CoreError(conflict);
      if (conflict === 'topic_index_moved') staleBatchErrors.add(error);
      if (transientConflict) transientFreshnessErrors.add(error);
      throw error;
    }
  };

  try {
    const proposal = await classify(snapshot, catalogView, { validateFresh }, basedOn.indexRevision, owner, allowNewTopics);
    if (transientConflict) return { status: 'idle' };
    const { skipped, ...result } = await uow.run(owner, {}, async (tx) => {
      try {
        return await placement.applyCardPlacement(tx, scope, basedOn, proposal);
      } catch (error) {
        if (isCoreError(error)) {
          if (error.code === 'topic_index_moved') staleBatchErrors.add(error);
          if (error.code === 'revision_conflict') applyConflicts.add(error);
        }
        throw error;
      }
    });
    if (skipped?.length && !result.placed.length && !result.stale?.length) return { status: 'idle' };
    return { status: 'applied', ...result };
  } catch (error) {
    if (!isCoreError(error)) throw error;
    const { code, kind, retryable } = error;
    const transientFreshness = transientFreshnessErrors.has(error);
    if (kind !== 'paused') {
      try {
        if (newlyExcluded.length) await markFailed(newlyExcluded, 'source_excluded');
        if (!transientFreshness && !hashesChanged && !newlyExcluded.length) {
          const transient = await uow.run(owner, {}, async (tx) => {
            const cards = await readCards(tx, basedOn.cards);
            const { visible, skipped } = await visibleSources(tx, basedOn.cards, cards);
            if (cards.length !== basedOn.cards.length) return skipped.size > 0;
            const ids = cards.map(({ id }) => id);
            const excluded = basedOn.cards.filter(({ cardId }) => !visible.has(cardId) && !skipped.has(cardId));
            if (excluded.length) {
              await placement.markCardsFailed(tx, scope, excluded.map(({ cardId }) => cardId), 'source_excluded', excluded);
              return skipped.size > 0;
            }
            if (skipped.size) return true;
            if (staleBatchErrors.has(error)) return;
            if (applyConflicts.has(error)) {
              const page = await placement.catalog(tx, scope, { cursor: null, limit: 1 });
              if (page.indexRevision !== basedOn.indexRevision) return;
              const pending = await placement.pendingCards(tx, scope, { limit: 5, cardIds: ids, includeTitleSources: true });
              const byId = new Map(pending.map(card => [card.cardId, card]));
              if (cards.some(card => {
                const candidate = byId.get(card.id);
                return candidate?.contentHash !== card.contentHash ||
                  sourceEvidence(card, visible.get(card.id), candidate.titleSources) !== sources.get(card.id);
              })) return;
            }
            await placement.markCardsFailed(tx, scope, ids, code, basedOn.cards);
          });
          if (transient && (applyConflicts.has(error) || staleBatchErrors.has(error))) return { status: 'idle' };
        }
      } catch {
        // A failed receipt write cannot replace the original error.
      }
    }
    if (transientFreshness) return { status: 'idle' };
    return { status: 'failed', error: { code, retryable } };
  }
}
