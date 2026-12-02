import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { CoreError, placePendingBatch, placePendingCardsBatch } from '../src/index.mjs';

// Core tests also run before the memory adapter's dependencies are installed.
const imports = new Map([
  ['@cairn-ink/core', new URL('../src/index.mjs', import.meta.url).href],
  ['@cairn-ink/core/routing', new URL('../src/routing/index.mjs', import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(imports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import('../../adapter-memory/src/index.mjs'));
} finally {
  resolver.deregister();
}

const scope = { owner: 'owner', namespace: null };
const card = {
  id: 'card', scope, origin: 'import', title: 'Guide', body: 'A guide', contentHash: 'guide-hash',
  date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
};
const failure = (code, retryable) => ({ status: 'failed', error: { code, retryable } });

function fixture() {
  let now = 1;
  const adapter = createMemoryAdapter({ capabilities: { placement: true, documentCards: true }, now: () => now });
  const { uow, memories, placement, harness } = adapter;
  const write = (fn) => uow.run(scope.owner, {}, fn);
  const read = (fn) => uow.run(scope.owner, { readOnly: true }, fn);
  return {
    options: { ...adapter, scope },
    write,
    async save(text, digest) {
      return write(tx => memories.insert(tx, scope, {
        kind: 'fact', origin: 'explicit', text, textHash: 'sha256:' + digest.repeat(64), confidence: 1,
        source: { kind: 'mcp', client: null, sessionId: null }, embedding: null,
      }, [], now));
    },
    index: () => read(async tx => (await placement.catalog(tx, scope, { cursor: null, limit: 1 })).indexRevision),
    async receipts(field) {
      const [state] = await harness.dump();
      const topicState = state.topics.find(({ namespace }) => namespace === scope.namespace);
      return (topicState?.[field] ?? []).map(([id, { code, attempts }]) => [id, code, attempts]);
    },
    advanceClock() { now += 3_600_000; },
    pendingMemories: () => read(tx => placement.pending(tx, scope, { limit: 5 })),
  };
}

function advanceBeforeReceipt(f) {
  return {
    async run(owner, options, fn) {
      if (!options.readOnly) {
        const before = await f.index();
        await f.save('Concurrent memory', 'b');
        assert.ok(await f.index() > before);
      }
      return f.options.uow.run(owner, options, fn);
    },
  };
}

const batchKinds = [
  {
    kind: 'memory', run: placePendingBatch, apply: 'applyPlacement', failures: 'failures',
    async seed(f) { return (await f.save('Original memory', 'a')).id; },
    proposal: ({ memories }) => ({ items: memories.map(({ id: memoryId }) => ({ memoryId, parentIds: [] })) }),
    outcome: id => ({ memoryId: id, topicIds: [] }),
  },
  {
    kind: 'card', run: placePendingCardsBatch, apply: 'applyCardPlacement', failures: 'cardFailures',
    async seed(f) {
      await f.write(tx => f.options.documentCards.put(tx, scope, card));
      return card.id;
    },
    proposal: ({ cards }) => ({ items: cards.map(({ cardId }) => ({ cardId, parentIds: [] })) }),
    outcome: id => ({ cardId: id, topicIds: [] }),
  },
];

for (const { kind, run, apply, failures, seed, proposal, outcome } of batchKinds) {
  test(`${kind}: an apply index error leaves the item pending for the next batch`, async () => {
    const f = fixture();
    const id = await seed(f);
    const { placement } = f.options;
    const options = { ...f.options, classify: proposal };
    assert.deepEqual(await run({
      ...options,
      placement: { ...placement, async [apply]() { throw new CoreError('topic_index_moved'); } },
    }), failure('topic_index_moved', true));
    assert.deepEqual(await f.receipts(failures), []);
    const retry = await run(options);
    assert.equal(retry.status, 'applied');
    assert.deepEqual(retry.placed, [outcome(id)]);
  });

  test(`${kind}: an index error before the apply callback keeps its receipt code`, async () => {
    const f = fixture();
    const id = await seed(f);
    const before = await f.index();
    const { placement, uow } = f.options;
    let rejectedApplyTransaction = false;
    let applyCalls = 0;
    assert.deepEqual(await run({
      ...f.options,
      classify: proposal,
      uow: {
        async run(owner, options, fn) {
          if (!options.readOnly && !rejectedApplyTransaction) {
            rejectedApplyTransaction = true;
            throw new CoreError('topic_index_moved');
          }
          return uow.run(owner, options, fn);
        },
      },
      placement: {
        ...placement,
        async [apply](...args) {
          applyCalls++;
          return placement[apply](...args);
        },
      },
    }), failure('topic_index_moved', true));
    assert.equal(applyCalls, 0);
    assert.equal(await f.index(), before);
    assert.deepEqual(await f.receipts(failures), [[id, 'topic_index_moved', 1]]);
  });

  test(`${kind}: a provider failure keeps its receipt code when the index advances`, async () => {
    const f = fixture();
    const id = await seed(f);
    assert.deepEqual(await run({
      ...f.options,
      uow: advanceBeforeReceipt(f),
      async classify() { throw new CoreError('provider_error'); },
    }), failure('provider_error', true));
    assert.deepEqual(await f.receipts(failures), [[id, 'provider_error', 1]]);
  });
}

test('memory: classification_failed stays final if the index advances before the receipt write', async () => {
  const f = fixture();
  const { id } = await f.save('Original memory', 'a');
  assert.deepEqual(await placePendingBatch({
    ...f.options,
    uow: advanceBeforeReceipt(f),
    async classify() { throw new CoreError('classification_failed'); },
  }), failure('classification_failed', false));
  assert.deepEqual(await f.receipts('failures'), [[id, 'classification_failed', 1]]);
  f.advanceClock();
  const pending = await f.pendingMemories();
  assert.equal(pending.length, 1);
  assert.notEqual(pending[0].memoryId, id);
});

test('card: an apply revision conflict stays pending when the index also moves', async () => {
  const f = fixture();
  const { documentCards, uow } = f.options;
  await f.write(tx => documentCards.put(tx, scope, card));
  const before = await f.index();
  assert.deepEqual(await placePendingCardsBatch({
    ...f.options,
    uow: {
      async run(owner, options, fn) {
        try {
          return await uow.run(owner, options, fn);
        } catch (error) {
          assert.equal(error.code, 'revision_conflict');
          assert.equal(await f.index(), before);
          await f.save('Concurrent memory', 'b');
          assert.ok(await f.index() > before);
          throw error;
        }
      },
    },
    async classify() {
      return { items: [{ cardId: card.id, parentIds: ['missing-parent'] }] };
    },
  }), failure('revision_conflict', false));
  assert.deepEqual(await f.receipts('cardFailures'), []);
  const pending = await uow.run(scope.owner, { readOnly: true }, tx =>
    f.options.placement.pendingCards(tx, scope, { limit: 5 }));
  assert.deepEqual(pending, [{ cardId: card.id, contentHash: card.contentHash }]);
});
