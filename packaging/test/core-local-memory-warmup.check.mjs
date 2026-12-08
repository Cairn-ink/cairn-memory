import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { scratch, sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { compareCardWarmup } from '../../tools/testing/local-card-warmup.qualification.mjs';
import { openLocalService, serveStdio } from '../core-local/host.mjs';
import { createLocalProvider, localClock } from '../core-local/local-provider.mjs';
import { localProviderProfile } from '../core-local/provider-config.mjs';

const scope = { owner: 'owner', namespace: 'personal\0' };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const memory = { types: ['memory'], intent: 'current' };
const mixed = { types: ['memory', 'card'], intent: 'current' };
const count = 1_050;
const { embedder: { model, dimensions } } = createLocalProvider({});
const coordinates = [1, ...Array(dimensions - 1).fill(0)];

function scheduler() {
  let time = performance.now();
  const tasks = new Set();
  return {
    now: () => time,
    advance(ms) { time += ms; },
    schedule(work, delay) {
      const task = { work, at: time + delay };
      tasks.add(task);
      return () => tasks.delete(task);
    },
    async step() {
      const task = [...tasks].sort((a, b) => a.at - b.at)[0];
      assert.ok(task, 'expected a warm-up or sweep step');
      tasks.delete(task);
      time = Math.max(time, task.at);
      await task.work();
    },
    get pending() { return tasks.size; },
  };
}

async function seed(t, size, card = false) {
  const file = scratch();
  t.after(() => file.remove());
  const storage = await openSqliteAdapter(file.path, { capabilities: { documentCards: true } });
  let first;
  try {
    await storage.uow.run(scope.owner, {}, async tx => {
      for (let i = 0; i < size; i++) {
        const text = 'A petrel returns to coastal marker ' + i + '.';
        const row = await storage.memories.insert(tx, scope, {
          text, textHash: 'sha256:' + sha256(text.toLowerCase()), kind: 'fact', origin: 'explicit',
          confidence: 1, source: { kind: 'import', client: null, sessionId: null }, embedding: null,
        }, [], i + 1);
        first ??= row;
      }
      if (card) {
        const body = 'Coastal notes about a petrel.';
        await storage.documentCards.put(tx, scope, {
          id: 'card', scope, origin: 'manual', title: 'Petrel', body, contentHash: sha256(body),
          date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
        });
      }
    });
  } finally { await storage.close(); }
  return { database: file.path, first };
}

function keyed(timer, requests) {
  let state = { after: null, failures: 0, nextAt: 0 };
  return {
    owner: scope.owner, key: 'synthetic', clock: { ...localClock, monotonicMs: timer.now },
    authorize() {}, authorizeV2() {},
    sweep: { scope, callbacks: () => ({
      now: timer.now, wallTime: timer.now, schedule: timer.schedule, jitter: () => 0,
      withState: async (_options, work) => work(state, async next => { state = next; }),
    }) },
    async request(url, options) {
      assert.equal(url, localProviderProfile.endpoint + 'embeddings');
      assert.equal(options.method, 'POST');
      const { input } = JSON.parse(options.body);
      requests.push(input);
      return Response.json({ object: 'list', model,
        data: input.map((_, index) => ({ index, embedding: coordinates })) });
    },
  };
}

function recordActions(t, storage) {
  const actions = [];
  function record(port, method, describe) {
    const original = port[method];
    t.mock.method(port, method, (...args) => {
      const action = describe(...args);
      if (action) actions.push(action);
      return original.apply(port, args);
    });
  }
  record(storage.contextRead, 'prepareLexical', (_set, { types, intent }, options) =>
    options.background && 'lexical:' + intent + ':' + types.join(','));
  if (storage.contextRead.cardVector) {
    record(storage.contextRead, 'cardVector', (_tx, _set, _query, _model, limit) => 'vector:' + limit);
  }
  record(storage.documentCards, 'embeddingBacklog', (_tx, _set, options) =>
    'backlog:' + (options.onlyCardIds ? 'current' : 'page'));
  record(storage.documentCards, 'putEmbedding', () => 'store-vector');
  return actions;
}

const observe = (storage, selection) => storage.uow.run(scope.owner, { readOnly: true }, tx =>
  storage.contextRead.observeIndex(tx, readSet, selection));

async function publish(storage, timer, size) {
  assert.equal((await observe(storage, memory)).ready, false, 'the projection starts unpublished');
  timer.advance(1_500);
  for (let step = 0; step < 60; step++) {
    if ((await observe(storage, memory)).ready) break;
    if (!timer.pending) break;
    await timer.step();
  }
  for (const selection of [mixed, memory]) {
    const projection = await observe(storage, selection);
    assert.equal(projection.byType.memory?.indexed, size, 'background published ' + selection.types.join(','));
    assert.equal(projection.cardPending, undefined);
  }
}

async function withHost(t, database, timer, provider, run) {
  t.mock.method(localClock, 'monotonicMs', timer.now);
  const input = new PassThrough(), output = new PassThrough();
  const shared = { authorize() {} };
  const serving = serveStdio(input, output, { owner: scope.owner, database, provider,
    warmSchedule: timer.schedule }, { shared });
  let id = 0;
  async function request(method, params) {
    const response = once(output, 'data');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const [frame] = await response;
    const reply = JSON.parse(frame);
    assert.equal(reply.id, id);
    assert.ok(reply.result, JSON.stringify(reply.error));
    return reply.result;
  }
  async function call(name, args) {
    const { content } = await request('tools/call', { name, arguments: args });
    const result = JSON.parse(content[0].text);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.value;
  }
  try {
    await request('initialize');
    assert.equal(shared.runtime, undefined);
    await call('inspect_memory', {});
    const { storage, sweep } = await shared.runtime;
    await run({ storage, sweep, call });
  } finally {
    input.end();
    try { await serving; }
    finally {
      output.end();
      await (await shared.runtime)?.close();
    }
  }
}

test('a keyless host publishes both current memory projections before a search', async t => {
  const { database } = await seed(t, count);
  const timer = scheduler();
  await withHost(t, database, timer, undefined, async ({ storage }) => {
    await publish(storage, timer, count);
  });
});

test('a keyed host with only memories warms lexically without card vector work or requests', async t => {
  const { database } = await seed(t, count);
  const timer = scheduler(), requests = [];
  await withHost(t, database, timer, keyed(timer, requests), async ({ storage }) => {
    const actions = recordActions(t, storage);
    await publish(storage, timer, count);
    timer.advance(60_000);
    await timer.step();
    assert.ok(actions.length >= 4, 'publication needed multiple bounded slices');
    assert.ok(actions.every(action => action.startsWith('lexical:')), JSON.stringify(actions));
    assert.deepEqual(requests, []);
  });
});

test('the keyed card warm-up preserves the prior actions and request count alongside keyless warm-up', async t => {
  const { database } = await seed(t, 1, true);
  async function run(open, database) {
    const timer = scheduler(), requests = [];
    const runtime = await open({ database, owner: scope.owner, provider: keyed(timer, requests) });
    try {
      const actions = recordActions(t, runtime.storage);
      for (let step = 0; timer.pending && step < 20; step++) await timer.step();
      assert.equal(timer.pending, 0);
      runtime.sweep.afterReply();
      await timer.step();
      return { actions, requests };
    } finally { await runtime.close(); }
  }
  await compareCardWarmup(run, openLocalService, database, path => {
    const copy = scratch();
    t.after(() => copy.remove());
    copyFileSync(path, copy.path);
    return copy.path;
  });

  // A write invalidates the same store's projections after reopening without a provider.
  const keyless = scheduler();
  await withHost(t, database, keyless, undefined, async ({ storage, call }) => {
    await call('remember_memory', { content: 'A second petrel rests near the inlet.' });
    await publish(storage, keyless, 2);
  });
});

test('forgetting on a keyless host triggers a second publication without a search', async t => {
  const { database, first } = await seed(t, count);
  const timer = scheduler();
  await withHost(t, database, timer, undefined, async ({ storage, call }) => {
    // Begin with an already published index, independently of the warm-up.
    for (const selection of [mixed, memory]) {
      for (let step = 0; step < 10 && !(await observe(storage, selection)).ready; step++) {
        await storage.contextRead.prepareLexical(readSet, selection, {});
      }
      assert.equal((await observe(storage, selection)).byType.memory.indexed, count);
    }
    for (let step = 0; timer.pending && step < 30; step++) {
      timer.advance(1_500);
      await timer.step();
    }
    const reply = await call('forget_memory', { memoryId: first.id, expectedRevision: first.revision });
    assert.equal(reply.forgotten, true);
    await publish(storage, timer, count - 1);
  });
});
