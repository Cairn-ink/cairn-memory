import { CoreError, isCoreError } from '../errors.mjs';
import { visibleDocumentCardRows } from '../routing/visibility.mjs';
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

  /** @param {Tx} tx @param {readonly StoredDocumentCardRecord[]} cards
   * @returns {Promise<Map<string, DocumentCardMemoryStates | undefined>>} */
  async function visibleSources(tx, cards) {
    if (!cards.length) return new Map();
    const refs = cards.map(({ id }) => /** @type {ItemRef} */ ({ type: 'card', id, namespace }));
    const visible = await fence.assertVisible(tx, { owner, namespaces: [namespace] }, refs);
    const shown = new Set(visible.filter((ref) => ref.type === 'card' && ref.namespace === namespace).map(({ id }) => id));
    if (!documentCards.visibilityInputs || !shown.size) return new Map();
    const candidates = refs.filter(({ id }) => shown.has(id));
    const evidence = await documentCards.visibilityInputs(tx, scope, candidates, { requireRaw: false });
    const inputs = new Map(candidates.map((ref, index) => [ref, evidence?.[index]]));
    const { rows } = await visibleDocumentCardRows(candidates.map(ref => ({ ref })), ref => {
      const input = inputs.get(ref);
      return input ? { ...input, requestedScope: scope } : null;
    });
    return new Map(rows.map(({ ref }) => [ref.id, inputs.get(ref)?.memoryStates]));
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
        if (ids.size) {
          const cardIds = [...ids];
          const currentGuards = guards.filter(({ cardId }) => ids.has(cardId));
          step = 'items';
          await placement.markCardsFailed(tx, scope, cardIds, code, currentGuards);
        }
      } catch (error) {
        if (itemFailure && step === 'items') itemFailure.error = error;
        throw error;
      }
    });
  }

  /** @type {PendingCard[]} */
  let picked = [];
  const snapshotRead = { step: /** @type {'transaction' | 'pending' | 'catalog' | 'items'} */ ('transaction') };
  /** @param {Tx} tx */
  async function readBatch(tx) {
    snapshotRead.step = 'pending';
    const pending = await placement.pendingCards(tx, scope, { limit: 5, includeTitleSources: true, includeOfferState: true });
    snapshotRead.step = 'transaction';
    if (!pending.length) return null;
    picked = pending;
    snapshotRead.step = 'catalog';
    const { indexRevision, catalogView } = await readClassificationCatalog(placement, tx, scope, catalogLimit);
    snapshotRead.step = 'items';
    const cards = await readCards(tx, pending);
    const visible = await visibleSources(tx, cards);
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
      if (cards.length > 1) return { ...failure, blame: 'batch', cards };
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

  /** @param {Tx} tx */
  async function indexIsStale(tx) {
    const { indexRevision } = await placement.catalog(tx, scope, { cursor: null, limit: 1 });
    return indexRevision !== basedOn.indexRevision;
  }

  let hashesChanged = false;
  /** @type {TopicCardPlacementGuard[]} */
  let newlyExcluded = [];
  const staleBatchErrors = new WeakSet();
  const applyConflicts = new WeakSet();
  const validateFresh = async () => {
    const conflict = await uow.run(owner, { readOnly: true }, async (tx) => {
      const cards = await readCards(tx, basedOn.cards);
      hashesChanged ||= cards.length !== basedOn.cards.length;
      const visible = await visibleSources(tx, cards);
      const excluded = new Set(cards.filter(({ id }) => !visible.has(id)).map(({ id }) => id));
      newlyExcluded = basedOn.cards.filter(({ cardId }) => excluded.has(cardId));
      if (cards.length !== basedOn.cards.length || newlyExcluded.length) return 'revision_conflict';
      return await indexIsStale(tx) ? 'topic_index_moved' : null;
    });
    if (conflict) {
      const error = new CoreError(conflict);
      if (conflict === 'topic_index_moved') staleBatchErrors.add(error);
      throw error;
    }
  };

  try {
    const proposal = await classify(snapshot, catalogView, { validateFresh }, basedOn.indexRevision, owner, allowNewTopics);
    const result = await uow.run(owner, {}, async (tx) => {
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
    return { status: 'applied', ...result };
  } catch (error) {
    if (!isCoreError(error)) throw error;
    const { code, kind, retryable } = error;
    if (kind !== 'paused') {
      try {
        if (newlyExcluded.length) await markFailed(newlyExcluded, 'source_excluded');
        if (!hashesChanged && !newlyExcluded.length) {
          await uow.run(owner, {}, async (tx) => {
            const cards = await readCards(tx, basedOn.cards);
            if (cards.length !== basedOn.cards.length) return;
            const visible = await visibleSources(tx, cards);
            const ids = cards.map(({ id }) => id);
            const excluded = basedOn.cards.filter(({ cardId }) => !visible.has(cardId));
            if (excluded.length) {
              return placement.markCardsFailed(tx, scope, excluded.map(({ cardId }) => cardId), 'source_excluded', excluded);
            }
            if (staleBatchErrors.has(error)) return;
            if (applyConflicts.has(error)) {
              if (await indexIsStale(tx)) return;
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
        }
      } catch {
        // A failed receipt write cannot replace the original error.
      }
    }
    return { status: 'failed', error: { code, retryable } };
  }
}
