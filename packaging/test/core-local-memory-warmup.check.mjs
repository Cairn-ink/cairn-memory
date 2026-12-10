import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test, { mock } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { scratch, sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { compareCardWarmup, installPauseReadRecorder, joinedPauseTables,
  ownerPauseTables } from '../../tools/testing/local-card-warmup.qualification.mjs';
import { openLocalService, serveStdio } from '../core-local/host.mjs';
import { createLocalProvider, localClock } from '../core-local/local-provider.mjs';
import { localProviderProfile } from '../core-local/provider-config.mjs';
import { sharedStorage } from '../core-local/shared-storage.mjs';

const recordPauseReads = installPauseReadRecorder(mock);
const scope = { owner: 'owner', namespace: 'personal\0' };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const memory = { types: ['memory'], intent: 'current' };
const mixed = { types: ['memory', 'card'], intent: 'current' };
const count = 1_050;
const { embedder: { model, dimensions } } = createLocalProvider({});
const coordinates = [1, ...Array(dimensions - 1).fill(0)];

function scheduler() {
  let time = Math.ceil(performance.now());
  const tasks = new Set();
  const scheduled = [];
  return {
    scheduled,
    now: () => time,
    advance(ms) { time += ms; },
    schedule(work, delay) {
      scheduled.push(delay);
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
    get delays() { return [...tasks].map(task => task.at - time).sort((a, b) => a - b); },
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
        const text = i === 0 ? 'A petrel returns to the fulgurite.' : 'A petrel returns to coastal marker ' + i + '.';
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

function keyed(timer, requests, actions = []) {
  let state = { after: null, failures: 0, nextAt: 0 };
  return {
    owner: scope.owner, key: 'synthetic', clock: { ...localClock, monotonicMs: timer.now },
    authorize() {}, authorizeV2() {},
    sweep: { scope, callbacks: () => ({
      now: timer.now, wallTime: timer.now, schedule: timer.schedule, jitter: () => 0,
      withState: async (_options, work) => {
        actions.push('sweep-state');
        await work(state, async next => { state = next; });
      },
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

function recordActions(t, storage, actions = []) {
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
  record(storage.contextRead, 'snapshotState', (_tx, _set, types) => 'snapshot:' + types.join(','));
  record(storage.contextRead, 'observeIndex', (_tx, _set, { types, intent }) => 'observe:' + intent + ':' + types.join(','));
  record(storage.pause, 'get', () => 'pause');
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
    const { ready, cardPending } = await observe(storage, mixed);
    if (ready && !cardPending) break;
    if (!timer.pending) break;
    await timer.step();
  }
  for (const selection of [memory, mixed]) {
    const projection = await observe(storage, selection);
    assert.equal(projection.byType.memory?.indexed, size, 'background published ' + selection.types.join(','));
    assert.equal(projection.cardPending, undefined);
  }
}

async function withHost(t, database, timer, provider, run, shared = { authorize() {} }) {
  t.mock.method(localClock, 'monotonicMs', timer.now);
  const input = new PassThrough(), output = new PassThrough();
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
    await run({ storage, sweep, call, shared });
  } finally {
    input.end();
    try { await serving; }
    finally {
      output.end();
      if (shared.close) await shared.close();
      else await (await shared.runtime)?.close();
    }
  }
}

test('a keyless host publishes both current memory projections before a search', async t => {
  const { database } = await seed(t, count);
  const timer = scheduler();
  await withHost(t, database, timer, undefined, async ({ storage }) => {
    await publish(storage, timer, count);
    assert.ok(timer.scheduled.includes(100), 'bounded warm-up reschedules after a 100 ms write gap');
  });
});

test('the keyless adapter and scheduler compare deadlines on the same clock', async t => {
  const { database } = await seed(t, count);
  const timer = scheduler();
  await withHost(t, database, timer, undefined, async ({ storage }) => {
    // A scheduled deadline based on this clock is already past on the live clock.
    timer.advance(-10_000);
    const prepared = await storage.contextRead.prepareLexical(readSet, memory,
      { background: true, deadlineAtMs: timer.now() + 75 });
    assert.equal(prepared.progressed, 1, 'the adapter uses the scheduler clock');
    timer.advance(10_000);
    await publish(storage, timer, count);
  });
});

test('a keyed host with only memories warms lexically without card vector work or requests', async t => {
  const { database } = await seed(t, count);
  const timer = scheduler(), requests = [], actions = [];
  await withHost(t, database, timer, keyed(timer, requests, actions), async ({ storage }) => {
    recordActions(t, storage, actions);
    await publish(storage, timer, count);
    for (let step = 0; !timer.scheduled.includes(2_000) && timer.pending && step < 20; step++) await timer.step();
    assert.ok(timer.scheduled.includes(2_000), 'the vector-capable sweep reached its first tick');
    assert.ok(actions.filter(action => action.startsWith('lexical:')).length >= 4, 'publication needed multiple bounded slices');
    assert.ok(!actions.some(action => /^(vector|backlog|store-vector)/u.test(action)), JSON.stringify(actions));
    assert.deepEqual(requests, []);
  });
});

test('the keyed card warm-up preserves the prior actions and request count alongside keyless warm-up', async t => {
  const { database } = await seed(t, 1, true);
  async function run(open, database, clock = localClock) {
    const timer = scheduler(), requests = [], actions = [];
    t.mock.method(clock, 'monotonicMs', timer.now);
    const runtime = await open({ database, owner: scope.owner, provider: keyed(timer, requests, actions) });
    const reads = [];
    const stopRecording = recordPauseReads(reads);
    try {
      recordActions(t, runtime.storage, actions);
      runtime.sweep.afterReply();
      const finish = runtime.sweep.enter();
      await timer.step(); // The first warm timer fires while the call is active.
      timer.advance(995);
      finish();
      const beforeTick = { actions: [...actions], delays: timer.delays };
      timer.advance(505); // End the quiet period, retaining the order of due tasks.
      await timer.step();
      const afterTick = { actions: [...actions], delays: timer.delays, scheduled: [...timer.scheduled] };
      for (let step = 0; timer.pending === 2 && step < 20; step++) await timer.step();
      assert.equal(timer.pending, 1);
      const trace = { beforeTick, afterTick, actions: [...actions], requests: [...requests], firstPauseReads: reads.splice(0) };
      await timer.step();
      return { ...trace, nextPauseReads: reads };
    } finally {
      stopRecording();
      await runtime.close();
    }
  }
  function copySeed(path) {
    const copy = scratch();
    t.after(() => copy.remove());
    copyFileSync(path, copy.path);
    return copy.path;
  }
  const keylessDatabase = copySeed(database);
  await compareCardWarmup(run, openLocalService, database, copySeed);

  // A write invalidates the same store's projections after reopening without a provider.
  const keyless = scheduler();
  await withHost(t, keylessDatabase, keyless, undefined, async ({ storage, call }) => {
    await publish(storage, keyless, 1);
    for (let step = 0; keyless.pending && step < 30; step++) await keyless.step();
    assert.equal(keyless.pending, 0);
    await call('remember_memory', { content: 'A second petrel rests near the inlet.' });
    await publish(storage, keyless, 2);
  });
});

async function vectorFirst(timer, sweep) {
  const release = sweep.enter();
  try {
    await timer.step(); // Consume the warm timer during foreground work.
    assert.deepEqual(timer.delays, [1_000]);
    timer.advance(995);
  } finally { release(); }
  assert.deepEqual(timer.delays, [5, 25]);
  timer.advance(505);
  await timer.step();
}

test('the first card observation survives a forget and reopen in the daemon', async t => {
  const { database, first } = await seed(t, 1, true);
  const timer = scheduler(), requests = [];
  const shared = sharedStorage(() => {}, database);
  const afterForget = shared.afterForget;
  let reopening;
  t.mock.method(shared, 'afterForget', () => { reopening = afterForget(); });
  await withHost(t, database, timer, keyed(timer, requests), async ({ sweep, call }) => {
    const reads = [];
    const stopRecording = recordPauseReads(reads);
    try {
      await vectorFirst(timer, sweep);
      assert.deepEqual(reads.splice(0), [joinedPauseTables, ownerPauseTables, ownerPauseTables, ownerPauseTables]);
      assert.equal(requests.length, 1);
      timer.advance(15_000); // Make the persisted vector state due again.
      const reply = await call('forget_memory', { memoryId: first.id, expectedRevision: first.revision });
      assert.equal(reply.forgotten, true);
      assert.ok(reopening);
      await reopening;
      const { sweep: reopened } = await shared.runtime;
      assert.notEqual(reopened, sweep);
      reads.length = 0;
      await vectorFirst(timer, reopened);
      assert.deepEqual(reads, [ownerPauseTables], 'the new sweep remembers the card observation');
      assert.equal(requests.length, 1);
    } finally { stopRecording(); }
  }, shared);
});

test('a paused first vector tick records the card generation for the next tick', async t => {
  const { database } = await seed(t, 1, true);
  const timer = scheduler(), requests = [];
  await withHost(t, database, timer, keyed(timer, requests), async ({ storage, sweep }) => {
    await storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.pause.set(tx, scope.owner, true));
    const get = storage.pause.get;
    let release;
    t.mock.method(storage.pause, 'get', async (...args) => {
      const result = await get(...args);
      assert.equal(result.paused, true);
      // Hold foreground through the end of the first tick. The next tick
      // must rely on the pause read, without an intervening lexical observation.
      release ??= sweep.enter();
      return result;
    });
    const reads = [];
    const stopRecording = recordPauseReads(reads);
    try {
      await vectorFirst(timer, sweep);
      assert.deepEqual(reads.splice(0), [joinedPauseTables]);
      assert.deepEqual(timer.delays, [15_000]);
      timer.advance(14_995);
      release();
      assert.deepEqual(timer.delays, [5, 25]);
      timer.advance(505);
      await timer.step();
      assert.deepEqual(reads, [ownerPauseTables], 'a paused positive generation is retained');
      assert.deepEqual(requests, []);
    } finally { stopRecording(); }
  });
});

test('an interrupted lexical turn retains the card generation it read', async t => {
  const { database } = await seed(t, 1, true);
  const timer = scheduler(), requests = [];
  await withHost(t, database, timer, keyed(timer, requests), async ({ storage, sweep }) => {
    const snapshotState = storage.contextRead.snapshotState;
    let release;
    const snapshot = t.mock.method(storage.contextRead, 'snapshotState', async (...args) => {
      const result = await snapshotState(...args);
      release = sweep.enter();
      return result;
    });
    await timer.step();
    snapshot.mock.restore();
    assert.ok(release, 'foreground aborted the turn as its card observation returned');
    timer.advance(995);
    release();
    assert.deepEqual(timer.delays, [5, 25]);
    timer.advance(505);
    const reads = [];
    const stopRecording = recordPauseReads(reads);
    try {
      await timer.step();
      assert.deepEqual(reads, Array(4).fill(ownerPauseTables));
      assert.equal(requests.length, 1);
    } finally { stopRecording(); }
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
    const result = await call('find_memory_candidates', { ...memory, query: 'fulgurite' });
    assert.equal(result.items.length, 0);
  });
});

test('a keyed version-one host warms lexically without vector work or requests', async t => {
  const { database } = await seed(t, count, true);
  const timer = scheduler(), requests = [];
  const { sweep: _sweep, authorizeV2: _authorizeV2, ...provider } = keyed(timer, requests);
  await withHost(t, database, timer, provider, async ({ storage }) => {
    const actions = recordActions(t, storage);
    await publish(storage, timer, count);
    assert.ok(!actions.some(action => /^(vector|backlog|store-vector)/u.test(action)), JSON.stringify(actions));
    assert.deepEqual(requests, []);
  });
});

test('a card added by another process is seen without rearming from a memory reply', async t => {
  const { database } = await seed(t, 2);
  const timer = scheduler(), requests = [];
  await withHost(t, database, timer, keyed(timer, requests), async ({ storage, call }) => {
    const actions = recordActions(t, storage);
    await publish(storage, timer, 2);
    for (let step = 0; timer.pending === 2 && step < 20; step++) await timer.step();
    assert.equal(timer.pending, 1);
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { openSqliteAdapter } from ${JSON.stringify(new URL('../../packages/adapter-sqlite/src/adapter.mjs', import.meta.url).href)};
      const storage = await openSqliteAdapter(process.argv[1], { capabilities: { documentCards: true } });
      const scope = JSON.parse(process.argv[2]);
      await storage.uow.run(scope.owner, {}, tx => storage.documentCards.put(tx, scope, {
        id: 'other', scope, origin: 'manual', title: 'Arrival', body: 'A new card.', contentHash: process.argv[3],
        date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
      }));
      await storage.close();
    `, database, JSON.stringify(scope), sha256('A new card.')], { timeout: 10_000 });
    const delays = timer.delays;
    actions.length = 0;
    await call('remember_memory', { content: 'Another petrel returns.' });
    assert.deepEqual(timer.delays, delays, 'a memory reply adds no timer before the already-armed vector tick');
    assert.ok(actions.every(action => action === 'pause'), JSON.stringify(actions));
    const foregroundRequests = requests.length;
    timer.advance(1_500);
    await timer.step();
    assert.equal(requests.length, foregroundRequests + 1);
  });
});

test('foreground entry cancels the wait for background authorization', async t => {
  const { database } = await seed(t, 1);
  const timer = scheduler();
  await withHost(t, database, timer, undefined, async ({ storage, call, shared }) => {
    const actions = recordActions(t, storage);
    const held = Promise.withResolvers();
    let entered = false;
    let backgroundSignal;
    shared.authorize = signal => {
      if (!entered) { entered = true; backgroundSignal = signal; return held.promise; }
    };
    const warming = timer.step();
    let foreground;
    try {
      await turn();
      assert.equal(entered, true);
      foreground = call('inspect_memory', {});
      const completed = await Promise.race([foreground.then(() => true), turn(false)]);
      assert.equal(completed, true, 'foreground replied without releasing the background check');
      assert.equal(backgroundSignal?.aborted, true);
      assert.deepEqual(actions, []);
    } finally {
      held.resolve();
      await warming;
      await foreground;
    }
  });
});

test('refused warm-up authorization backs off on the pending delay', async t => {
  const { database } = await seed(t, 1);
  const timer = scheduler();
  await withHost(t, database, timer, undefined, async ({ storage, shared }) => {
    const actions = recordActions(t, storage);
    shared.authorize = () => { throw new Error('authority withdrawn'); };
    await timer.step();
    assert.deepEqual(timer.delays, [15_000]);
    assert.deepEqual(actions, []);
  });
});

test('a pending quiet-period delay lets the process exit', async t => {
  const { database } = await seed(t, 1);
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const delay = timers.setTimeout;
    timers.setTimeout = (ms, value, options) => {
      process.stdout.write('quiet\\n');
      return delay(ms, value, options).then(result => {
        process.stdout.write('elapsed\\n');
        return result;
      });
    };
    syncBuiltinESMExports();
    const { openLocalService } = await import(${JSON.stringify(new URL('../core-local/host.mjs', import.meta.url).href)});
    let work;
    const runtime = await openLocalService({ database: process.argv[1], owner: 'owner',
      warmSchedule(step) { work = step; return () => {}; } });
    runtime.sweep?.afterReply();
    void work?.();
  `, database], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(output, 'quiet\n');
});
