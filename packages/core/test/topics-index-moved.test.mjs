import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoreError, placePendingBatch, placePendingCardsBatch } from '../src/index.mjs';

const scope = { owner: 'owner', namespace: 'notes' };
const memory = { id: 'note', revision: 1, kind: 'fact', text: 'A note' };
const card = {
  id: 'guide', scope, origin: 'import', sourceMessage: null, sourceMemories: [],
  title: 'Guide', body: 'A document card', contentHash: 'hash', date: null, sentences: [], stale: [],
};

function harness(record, applyResult) {
  let indexRevision = 1;
  let applied = false;
  let applyCalls = 0;
  const receipts = [];
  return {
    scope,
    uow: { async run(owner, _options, fn) { return fn({ owner }); } },
    async catalog() { return { items: [], exhausted: true, indexRevision }; },
    pending(guard) { return !applied && !receipts.length ? [guard] : []; },
    async apply(_tx, _scope, basedOn, proposal) {
      applyCalls++;
      if (basedOn.indexRevision !== indexRevision) throw new CoreError('revision_conflict');
      applied = true;
      return applyResult(proposal);
    },
    async markFailed(_tx, _scope, ids, code) { receipts.push({ ids, code }); },
    moveIndex() { indexRevision++; },
    get applyCalls() { return applyCalls; },
    receipts,
    id: record.id,
  };
}

function memoryBatch() {
  const h = harness(memory, ({ items }) => ({
    placed: items.map(({ memoryId, parentIds }) => ({ memoryId, topicIds: parentIds })), createdTopics: [],
  }));
  const proposalFor = ({ memories }) => ({ items: memories.map(({ id }) => ({ memoryId: id, parentIds: [] })) });
  const run = (classify) => placePendingBatch({
    scope, classify, uow: h.uow,
    placement: {
      async pending() { return h.pending({ memoryId: memory.id, revision: memory.revision }); },
      catalog: h.catalog, applyPlacement: h.apply, markFailed: h.markFailed,
    },
    memories: { async get() { return memory; }, async readRevision() { return { revision: memory.revision }; } },
  });
  return { h, run, proposalFor, placed: { memoryId: memory.id, topicIds: [] } };
}

function cardBatch() {
  const h = harness(card, ({ items }) => ({ placed: items.map(({ cardId, parentIds }) => ({ cardId, topicIds: parentIds })) }));
  const proposalFor = ({ cards }) => ({ items: cards.map(({ cardId }) => ({ cardId, parentIds: [] })) });
  const run = (classify) => placePendingCardsBatch({
    scope, classify, uow: h.uow,
    placement: {
      async pendingCards() { return h.pending({ cardId: card.id, contentHash: card.contentHash }); },
      catalog: h.catalog, applyCardPlacement: h.apply, markCardsFailed: h.markFailed,
    },
    documentCards: {
      async get() { return card; },
      async visibilityInputs(_tx, requestedScope) {
        return [{ card, requestedScope, memoryStates: new Map(), textFacts: [] }];
      },
    },
    fence: { async assertVisible(_tx, _readSet, refs) { return refs; } },
  });
  return { h, run, proposalFor, placed: { cardId: card.id, topicIds: [] } };
}

async function assertStaleAttemptStaysPending({ h, run, proposalFor, placed }, beforeApply) {
  assert.deepEqual(await run(async (snapshot, _catalog, { validateFresh }) => {
    if (beforeApply) await validateFresh();
    h.moveIndex();
    if (!beforeApply) await validateFresh();
    return proposalFor(snapshot);
  }), {
    status: 'failed',
    error: beforeApply ? { code: 'revision_conflict', retryable: false } : { code: 'topic_index_moved', retryable: true },
  });
  assert.equal(h.applyCalls, Number(beforeApply));
  const retry = await run(async (snapshot, _catalog, { validateFresh }) => {
    await validateFresh();
    return proposalFor(snapshot);
  });
  assert.deepEqual({ receipts: h.receipts, status: retry.status, placed: retry.placed }, {
    receipts: [], status: 'applied', placed: [placed],
  });
}

for (const [kind, batch] of [['memory', memoryBatch], ['card', cardBatch]]) {
  test(`${kind}: an index move caught by validateFresh leaves the batch pending`, async () => {
    await assertStaleAttemptStaysPending(batch(), false);
  });

  test(`${kind}: an apply conflict with a moved index leaves the batch pending`, async () => {
    await assertStaleAttemptStaysPending(batch(), true);
  });

  test(`${kind}: a provider failure with a moved index still writes the legacy receipt`, async () => {
    const { h, run } = batch();
    assert.deepEqual(await run(async (_snapshot, _catalog, { validateFresh }) => {
      await validateFresh();
      h.moveIndex();
      throw new CoreError('provider_error');
    }), { status: 'failed', error: { code: 'provider_error', retryable: true } });
    assert.deepEqual(h.receipts, [{ ids: [h.id], code: 'topic_index_moved' }]);

    // Under the same index change, a freshness failure alone leaves no receipt.
    await assertStaleAttemptStaysPending(batch(), false);
  });
}
