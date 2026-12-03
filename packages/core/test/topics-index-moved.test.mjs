import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { CoreError, placePending, placePendingBatch, placePendingCards, placePendingCardsBatch } from '../src/index.mjs';

// The core suite runs before the adapter's dependency install in CI.
const adapterImports = new Map([
  ['@cairn-ink/core', new URL('../src/index.mjs', import.meta.url).href],
  ['@cairn-ink/core/routing', new URL('../src/routing/index.mjs', import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(adapterImports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import('../../adapter-memory/src/index.mjs'));
} finally {
  resolver.deregister();
}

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
  const options = {
    scope, uow: h.uow,
    placement: {
      async pending() { return h.pending({ memoryId: memory.id, revision: memory.revision }); },
      catalog: h.catalog, applyPlacement: h.apply, markFailed: h.markFailed,
    },
    memories: { async get() { return memory; }, async readRevision() { return { revision: memory.revision }; } },
  };
  return {
    h, proposalFor, placed: { memoryId: memory.id, topicIds: [] },
    run: (classify) => placePendingBatch({ ...options, classify }),
    runModel: (modelOptions) => placePending({ ...options, ...modelOptions }),
  };
}

function cardBatch() {
  const h = harness(card, ({ items }) => ({ placed: items.map(({ cardId, parentIds }) => ({ cardId, topicIds: parentIds })) }));
  const proposalFor = ({ cards }) => ({ items: cards.map(({ cardId }) => ({ cardId, parentIds: [] })) });
  const options = {
    scope, uow: h.uow,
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
  };
  return {
    h, proposalFor, placed: { cardId: card.id, topicIds: [] },
    run: (classify) => placePendingCardsBatch({ ...options, classify }),
    runModel: (modelOptions) => placePendingCards({ ...options, ...modelOptions }),
  };
}

const indexMoved = { status: 'failed', error: { code: 'topic_index_moved', retryable: true } };
const revisionConflict = { status: 'failed', error: { code: 'revision_conflict', retryable: false } };

async function assertStaleAttemptStaysPending({ h, run, proposalFor, placed }) {
  assert.deepEqual(await run(async (_snapshot, _catalog, { validateFresh }) => {
    h.moveIndex();
    await validateFresh();
    assert.fail('Freshness check accepted a moved index');
  }), indexMoved);
  assert.equal(h.applyCalls, 0);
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
    await assertStaleAttemptStaysPending(batch());
  });

  const applyConflictOutcome = kind === 'card' ? 'leaves the card pending' : 'writes the legacy receipt';
  test(`${kind}: an apply conflict with a moved index ${applyConflictOutcome}`, async () => {
    const { h, run, proposalFor } = batch();
    assert.deepEqual(await run(async (snapshot, _catalog, { validateFresh }) => {
      await validateFresh();
      h.moveIndex();
      return proposalFor(snapshot);
    }), revisionConflict);
    assert.equal(h.applyCalls, 1);
    assert.deepEqual(h.receipts, kind === 'card' ? [] : [{ ids: [h.id], code: 'revision_conflict' }]);
    if (kind === 'card') {
      const retry = await run(async snapshot => proposalFor(snapshot));
      assert.equal(retry.status, 'applied');
    }
  });

  test(`${kind}: an external index error from the classifier writes a receipt with an unchanged index`, async () => {
    const { h, run } = batch();
    assert.deepEqual(await run(async (_snapshot, _catalog, { validateFresh }) => {
      await validateFresh();
      throw new CoreError('topic_index_moved');
    }), indexMoved);
    assert.deepEqual(h.receipts, [{ ids: [h.id], code: 'topic_index_moved' }]);
  });

  for (const source of ['gate', 'model wrapper']) {
    test(`${kind}: an external index error from the ${source} writes a receipt with an unchanged index`, async () => {
      const { h, runModel } = batch();
      const raise = () => { throw new CoreError('topic_index_moved'); };
      const model = {
        contextWindow: 8192, countTokens: () => 1,
        async call() { assert.fail('The model must not run after the error'); },
      };
      const gate = { assertOpen: source === 'gate' ? raise : () => {} };
      const deadline = source === 'model wrapper' ? { check() {}, expired: raise } : undefined;
      assert.deepEqual(await runModel({ model, gate, deadline }), indexMoved);
      assert.deepEqual(h.receipts, [{ ids: [h.id], code: 'topic_index_moved' }]);
    });
  }

  test(`${kind}: a provider failure with a moved index still writes the legacy receipt`, async () => {
    const { h, run } = batch();
    assert.deepEqual(await run(async (_snapshot, _catalog, { validateFresh }) => {
      await validateFresh();
      h.moveIndex();
      throw new CoreError('provider_error');
    }), { status: 'failed', error: { code: 'provider_error', retryable: true } });
    assert.deepEqual(h.receipts, [{ ids: [h.id], code: 'provider_error' }]);

    // Under the same index change, a freshness failure alone leaves no receipt.
    await assertStaleAttemptStaysPending(batch());
  });
}

test('card: an invalid L2 parent followed by an index advance leaves the card pending', async () => {
  const { uow, placement, documentCards, fence, memories, harness } = createMemoryAdapter({
    capabilities: { placement: true, documentCards: true }, now: () => 1,
  });
  const write = (fn) => uow.run(scope.owner, {}, fn);
  const readIndex = async (tx) => (await placement.catalog(tx, scope, { cursor: null, limit: 1 })).indexRevision;
  const index = () => uow.run(scope.owner, { readOnly: true }, readIndex);
  const { id: memoryId, revision } = await write((tx) => memories.insert(tx, scope, {
    kind: memory.kind, origin: 'explicit', text: memory.text, textHash: 'sha256:' + 'a'.repeat(64),
    confidence: 1, source: { kind: 'mcp', client: null, sessionId: null }, embedding: null,
  }, [], 1));
  const { createdTopics } = await write(async (tx) => placement.applyPlacement(tx, scope, {
    indexRevision: await readIndex(tx), memoryRevisions: [{ memoryId, revision }],
  }, { items: [{ memoryId, parentIds: [], newL1: { title: 'Notes', parentL2Ids: [], newL2Title: 'Overview' } }] }));
  const parent = createdTopics.find(({ level }) => level === 'L2');
  assert.ok(parent);
  await write((tx) => documentCards.put(tx, scope, card));
  const originalIndex = await index();

  const result = await placePendingCardsBatch({
    scope, placement, documentCards, fence,
    uow: {
      async run(owner, options, fn) {
        try {
          return await uow.run(owner, options, fn);
        } catch (error) {
          assert.equal(options.readOnly, undefined);
          assert.equal(error.code, 'revision_conflict');
          assert.equal(await index(), originalIndex);
          // Advance the index after apply has rejected and released its write lock.
          await write((tx) => documentCards.put(tx, scope, { ...card, id: 'concurrent', contentHash: 'new-hash' }));
          assert.ok(await index() > originalIndex);
          throw error;
        }
      },
    },
    async classify({ cards }, _catalog, { validateFresh }) {
      await validateFresh();
      assert.deepEqual(cards.map(({ cardId }) => cardId), [card.id]);
      return { items: [{ cardId: card.id, parentIds: [parent.id] }] };
    },
  });
  assert.deepEqual(result, revisionConflict);
  const [state] = await harness.dump();
  const { cardFailures } = state.topics.find(({ namespace }) => namespace === scope.namespace);
  assert.deepEqual(cardFailures, []);
  const pending = await uow.run(scope.owner, { readOnly: true }, tx => placement.pendingCards(tx, scope, { limit: 5 }));
  assert.ok(pending.some(({ cardId, contentHash }) => cardId === card.id && contentHash === card.contentHash));
});
