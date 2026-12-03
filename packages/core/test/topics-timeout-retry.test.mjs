import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createCaptureDeadline } from '../src/capture/deadline.mjs';
import { placePending, placePendingCards } from '../src/index.mjs';

// Core tests run before the memory adapter's dependency install in CI.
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
const retryAfterMs = 3_600_000;
const maxAttempts = 3;
const failed = { status: 'failed', error: { code: 'model_timeout', retryable: false } };
const idle = { status: 'idle' };

async function fixture(kind) {
  let now = 100;
  let calls = 0;
  let elapsed;
  const { uow, memories, placement, documentCards, fence, harness } = createMemoryAdapter({
    now: () => now, capabilities: { placement: true, documentCards: true },
  });
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
  const card = {
    id: 'card', scope, origin: 'import', title: 'Guide', body: 'A guide', contentHash: 'guide-hash',
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
  };
  let id;
  if (kind === 'memory') {
    ({ id } = await write(tx => memories.insert(tx, scope, {
      kind: 'fact', origin: 'explicit', text: 'A note', textHash: 'sha256:' + 'a'.repeat(64), confidence: 1,
      source: { kind: 'mcp', client: null, sessionId: null }, embedding: null,
    }, [], now)));
  } else {
    id = card.id;
    await write(tx => documentCards.put(tx, scope, card));
  }
  const run = kind === 'memory' ? placePending : placePendingCards;
  const model = {
    contextWindow: 8192,
    countTokens: () => 1,
    async call(_stage, { input }) {
      calls++;
      if (elapsed !== undefined) elapsed = 120_000;
      return { items: input.memories.map(({ id: memoryId }) => ({ memoryId, parentIds: [] })) };
    },
  };
  return {
    id,
    get calls() { return calls; },
    advance(ms) { now += ms; },
    run(timeOut = false) {
      elapsed = timeOut ? 0 : undefined;
      const deadline = timeOut ? createCaptureDeadline(120_000, { monotonicMs: () => elapsed }) : undefined;
      return run({ scope, uow, memories, placement, documentCards, fence, model, deadline, gate: { assertOpen() {} } });
    },
    async state() {
      const [owner] = await harness.dump();
      const topics = owner.topics.find(({ namespace }) => namespace === scope.namespace);
      const failures = kind === 'memory' ? topics.failures : topics.cardFailures;
      const outcomes = kind === 'memory' ? topics.outcomes : topics.cardOutcomes;
      return {
        failures: failures.map(([id, { code, attempts }]) => ({ id, code, attempts })),
        outcomes: outcomes.map(({ id, memberships }) => ({ id, memberships })),
      };
    },
  };
}

for (const kind of ['memory', 'card']) {
  test(`${kind} batch retries a model timeout after backoff and writes a placement outcome`, async () => {
    const f = await fixture(kind);
    assert.deepEqual(await f.run(true), failed);
    assert.equal(f.calls, 1);
    assert.deepEqual(await f.state(), {
      failures: [{ id: f.id, code: 'model_timeout', attempts: 1 }], outcomes: [],
    });
    f.advance(retryAfterMs - 1);
    assert.deepEqual(await f.run(), idle);
    assert.equal(f.calls, 1);

    f.advance(2);
    const result = await f.run();
    assert.equal(result.status, 'applied');
    assert.deepEqual(result.placed, [{ [kind === 'memory' ? 'memoryId' : 'cardId']: f.id, topicIds: [] }]);
    assert.equal(f.calls, 2);
    assert.deepEqual((await f.state()).outcomes, [{ id: f.id, memberships: [] }]);
    assert.deepEqual(await f.run(), result);
    assert.equal(f.calls, 3);
    assert.deepEqual(await f.run(), idle);
    f.advance(retryAfterMs + 1);
    if (kind === 'memory') {
      assert.deepEqual(await f.run(), idle);
      assert.equal(f.calls, 3);
    } else {
      assert.equal((await f.run()).status, 'applied');
      assert.equal(f.calls, 4);
    }
  });

  test(`${kind} batch stops dispatching after the timeout attempt cap`, async () => {
    const f = await fixture(kind);
    for (let attempts = 1; attempts <= maxAttempts; attempts++) {
      assert.deepEqual(await f.run(true), failed);
      assert.equal(f.calls, attempts);
      assert.deepEqual(await f.state(), {
        failures: [{ id: f.id, code: 'model_timeout', attempts }], outcomes: [],
      });
      f.advance(retryAfterMs + 1);
    }
    assert.deepEqual(await f.run(), idle);
    assert.equal(f.calls, maxAttempts);
  });
}
