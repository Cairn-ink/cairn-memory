import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { scratch, sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { serveStdio } from '../core-local/host.mjs';
import { createLocalProvider, localClock } from '../core-local/local-provider.mjs';
import { localProviderProfile } from '../core-local/provider-config.mjs';
import { callTool } from '../core-local/wire-tools.mjs';

const scope = { owner: 'owner', namespace: 'personal\0' };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const selection = { types: ['memory', 'card'], intent: 'current' };
const query = 'petrel';
const cardCount = 215;
const { embedder: { model, dimensions } } = createLocalProvider({});
const coordinates = [1, ...Array(dimensions - 1).fill(0)];
const embedding = { model, vector: Float32Array.from(coordinates, (_, i) => Number(i === 1)) };

function timers() {
  let time = 0, workTime = 0;
  const tasks = new Set();
  const peek = () => [...tasks].sort((a, b) => a.at - b.at)[0];
  async function step() {
    const task = peek();
    assert.ok(task, 'expected a scheduled step');
    tasks.delete(task);
    time = task.at;
    // The sweep's own quiet delay is unreferenced; hold the loop open and bound the wait.
    let limit;
    try {
      await Promise.race([task.work(), new Promise((_, reject) => {
        limit = setTimeout(() => reject(new Error('scheduled step did not settle within 60 s')), 60_000);
      })]);
    } finally {
      clearTimeout(limit);
    }
    await nextTurn();
  }
  return {
    now: () => time + workTime,
    wallTime: () => time,
    charge(ms) { workTime += ms; },
    schedule(work, delay) {
      const task = { work, at: time + delay, delay };
      tasks.add(task);
      return () => tasks.delete(task);
    },
    step,
    pending: () => tasks.size,
    async runWarmSteps() {
      let steps = 0;
      while (peek()?.delay < 1000) {
        assert.ok(++steps <= 100, 'warm-up did not finish');
        await step();
      }
      return steps;
    },
  };
}

function put(storage, tx, id, title, body, vector) {
  return storage.documentCards.put(tx, scope, { id, scope, origin: 'manual', title, body,
    contentHash: sha256(body), date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] }, vector);
}

async function fixture(run) {
  const file = scratch();
  let engine;
  const close = async () => {
    const current = engine;
    engine = undefined;
    await current?.close();
  };
  try {
    const seed = await openSqliteAdapter(file.path, { capabilities: { documentCards: true } });
    try {
      await seed.uow.run(scope.owner, { pauseLock: true }, async tx => {
        for (let i = 0; i < cardCount; i++) {
          await put(seed, tx, `card-${i}`, i === 0 ? 'Petrel notes' : 'Weather', 'Ocean current. '.repeat(80), embedding);
        }
      });
    } finally { await seed.close(); }

    const timer = timers(), posts = [];
    let state = { after: null, failures: 0, nextAt: 0 };
    engine = await openStorage(file.path, undefined, { provider: {
      owner: scope.owner, key: 'synthetic', clock: { ...localClock, monotonicMs: timer.now },
      authorize() {}, authorizeV2() {},
      sweep: { scope, callbacks: () => ({
        now: timer.now, wallTime: timer.wallTime, schedule: timer.schedule, jitter: () => 0,
        withState: async (_options, work) => work(state, async next => { state = next; }),
      }) },
      async request(url, options) {
        assert.equal(url, localProviderProfile.endpoint + 'embeddings');
        assert.equal(options.method, 'POST');
        const { input } = JSON.parse(options.body);
        posts.push(input);
        return Response.json({ object: 'list', model, data: input.map((_, index) => ({ index, embedding: coordinates })) });
      },
    } });
    const { storage, service, sweep } = engine;
    const text = 'A petrel dives for fish.';
    await storage.uow.run(scope.owner, {}, tx => storage.memories.insert(tx, scope, {
      text, textHash: 'sha256:' + sha256(text.toLowerCase()), kind: 'fact', origin: 'explicit', confidence: 1,
      source: { kind: 'import', client: null, sessionId: null }, embedding: { model, vector: coordinates },
    }, [], 1));
    const call = async name => {
      const leave = sweep.enter();
      try {
        const output = await callTool(service, scope, { issue: () => null }, name, { ...selection, query });
        const result = JSON.parse(output.content[0].text);
        assert.equal(result.ok, true, JSON.stringify(result.error));
        const diagnostics = Object.values(output._meta ?? {}).find(value => value?.candidates);
        return { candidates: diagnostics?.candidates ?? result.value, items: diagnostics?.items ?? result.value.items };
      } finally { leave(); }
    };
    await run({ storage, sweep, timer, posts, call, state: () => state, close });
  } finally {
    try { await close(); }
    finally { file.remove(); }
  }
}

const observe = storage => storage.uow.run(scope.owner, { readOnly: true }, tx =>
  storage.contextRead.observeIndex(tx, readSet, selection));

async function captureWithoutCardChanges(storage) {
  const text = 'A petrel returns to the coast.';
  await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    await storage.memories.insert(tx, scope, {
      text, textHash: 'sha256:' + sha256(text.toLowerCase()), kind: 'fact', origin: 'explicit', confidence: 1,
      source: { kind: 'import', client: null, sessionId: null }, embedding: { model, vector: coordinates },
    }, [], 2);
    const raw = await storage.raw.archive(tx, {
      scope, client: 'fixture', sessionId: 'conversation', eventId: 'capture', payloadDigest: sha256(text),
    }, [{ id: 'message', content: text, role: 'user', occurredAtMs: 2 }]);
    assert.equal(raw.archived, 1);
  });
}

function assertComplete({ candidates, items }, expectedCards, expectedMemories = 1) {
  assert.equal(candidates.coverage.status, 'complete');
  assert.equal(candidates.coverage.byType.memory.indexed, expectedMemories);
  assert.equal(candidates.coverage.byType.memory.embedded, expectedMemories);
  assert.equal(candidates.coverage.byType.card.indexed, expectedCards);
  assert.equal(candidates.coverage.byType.card.embedded, expectedCards);
  assert.equal(candidates.trace.maintenance.canonicalRows, 0);
  assert.ok(items.some(({ ref }) => ref.type === 'memory'));
  assert.ok(items.some(({ ref }) => ref.type === 'card'));
}

test('a capture with no card change republishes the card index in one foreground read', () =>
  fixture(async ({ storage, timer, call, posts }) => {
    await timer.runWarmSteps();
    assert.equal((await observe(storage)).byType.card.indexed, cardCount);
    await captureWithoutCardChanges(storage);
    assert.equal((await observe(storage)).ready, false);
    for (let reads = 1; reads <= 10; reads++) {
      await call('find_memory_candidates');
      const index = await observe(storage);
      if (index.ready && !index.cardPending) {
        assert.equal(index.byType.card.indexed, cardCount);
        assert.equal(reads, 1, 'reads needed to republish unchanged cards without warm-up');
        assert.deepEqual(posts, [[query]]);
        return;
      }
    }
    assert.fail('unchanged cards needed more than ten reads');
  }));

test('host warms both card projections before the first tool and again after a storing tick', () =>
  fixture(async ({ storage, sweep, timer, posts, call, state }) => {
    const { cardVector } = storage.contextRead;
    const snapshots = [];
    storage.contextRead.cardVector = async (...args) => {
      const result = await cardVector(...args);
      if (args[4] === 0) {
        assert.equal(args[5].deadlineAtMs - timer.now(), 250);
        snapshots.push(result.coverage);
      }
      return result;
    };
    const complete = count => ({ eligible: count, embedded: count, complete: true });
    assert.ok(await timer.runWarmSteps() > 1, 'creation must schedule bounded warm-up steps');
    assert.deepEqual(posts, [], 'startup warm-up is local');
    assert.deepEqual(snapshots.at(-1), complete(cardCount));
    assertComplete(await call('find_memory_candidates'), cardCount);
    assert.deepEqual(posts, [[query]]);
    assertComplete(await call('read_memory_context'), cardCount);
    assert.deepEqual(posts, [[query], [query]]);

    const title = 'Petrel direction', body = 'A new note.';
    await storage.uow.run(scope.owner, { pauseLock: true }, tx => put(storage, tx, 'a-new-card', title, body));
    sweep.afterReply();
    await timer.step();
    for (let turns = 0; state().nextAt === 0 && turns < 30; turns++) await nextTurn();
    assert.ok(state().nextAt > timer.now());
    const expected = [[query], [query], [title + '\n\n' + body]];
    assert.deepEqual(posts, expected);
    await timer.runWarmSteps();
    assert.deepEqual(posts, expected, 'post-tick warm-up is local');
    assert.deepEqual(snapshots.at(-1), complete(cardCount + 1));
    assertComplete(await call('find_memory_candidates'), cardCount + 1);
    assert.deepEqual(posts, [...expected, [query]]);
  }));

test('the first default-deadline read after a storing tick is hybrid', t =>
  fixture(async ({ storage, sweep, timer, posts, call }) => {
    const prepare = DatabaseSync.prototype.prepare;
    let scanned = 0;
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      const statement = prepare.call(this, sql);
      if (!sql.includes('SELECT c.id, c.state, c.revision, c.body_revision,')) return statement;
      return { *iterate(...args) {
        for (const row of statement.iterate(...args)) {
          scanned++;
          timer.charge(1);
          yield row;
        }
      } };
    });
    await timer.runWarmSteps();
    assert.equal(scanned, cardCount);

    const title = 'Petrel direction', body = 'A new note.';
    await storage.uow.run(scope.owner, { pauseLock: true }, tx => put(storage, tx, 'a-new-card', title, body));
    sweep.afterReply();
    await timer.step();
    assert.deepEqual(posts, [[title + '\n\n' + body]]);
    assert.equal(scanned, 2 * cardCount + 1);

    const result = await call('read_memory_context');
    assertComplete(result, cardCount + 1);
    assert.equal(result.candidates.channels.lexical.state, 'ready');
    assert.deepEqual(result.candidates.channels.lexical.causes, []);
    assert.equal(result.candidates.channels.semantic.state, 'ready');
    assert.equal(result.candidates.trace.effective, 'hybrid');
    assert.deepEqual(posts.slice(1), [[query]]);
    assert.equal(scanned, 2 * cardCount + 1);
  }));

test('the next idle tick warms indexes invalidated by a capture with no card change', () =>
  fixture(async ({ storage, sweep, timer, posts, call, state }) => {
    await timer.runWarmSteps();
    assert.equal((await observe(storage)).byType.card.indexed, cardCount);
    const { prepareLexical } = storage.contextRead;
    let preparations = 0;
    storage.contextRead.prepareLexical = (...args) => { preparations++; return prepareLexical(...args); };
    sweep.afterReply();
    await timer.step();
    for (let ticks = 1; state().after !== null && ticks <= cardCount; ticks++) await timer.step();
    assert.equal(state().nextAt - timer.wallTime(), 60_000);
    assert.equal(preparations, 0, 'a ready tick only checks readiness');
    assert.equal(timer.pending(), 1, 'a ready tick schedules only the next sweep');

    await captureWithoutCardChanges(storage);
    assert.equal((await observe(storage)).ready, false);
    await timer.step();
    await timer.runWarmSteps();
    assert.ok(preparations > 0, 'the idle tick must warm the invalidated indexes');
    assert.deepEqual(posts, []);
    assertComplete(await call('find_memory_candidates'), cardCount, 2);
    assert.deepEqual(posts, [[query]]);
  }));

test('foreground reads take priority between warm-up steps, and close cancels further steps', () =>
  fixture(async ({ storage, sweep, timer, posts, call, close }) => {
    const { prepareLexical, observeIndex } = storage.contextRead;
    let preparations = 0;
    storage.contextRead.prepareLexical = (...args) => { preparations++; return prepareLexical(...args); };
    await timer.step();
    const leave = sweep.enter();
    try {
      const before = preparations;
      await timer.step();
      assert.equal(preparations, before, 'the scheduled warm-up yields to foreground');
      assert.ok((await call('find_memory_candidates')).items.some(({ ref }) => ref.type === 'memory'));
      assert.equal(preparations, before + 1);
    } finally { leave(); }
    await timer.step();
    assert.ok(preparations >= 3, 'warm-up resumes when foreground exits');
    const observed = await storage.uow.run(scope.owner, { readOnly: true }, tx => observeIndex(tx, readSet, selection));
    assert.equal(observed.ready, true);
    assert.ok(timer.pending() > 0);
    const before = preparations;
    await close();
    assert.equal(timer.pending(), 0);
    assert.equal(preparations, before);
    assert.deepEqual(posts, [[query]]);
  }));

test('stdio keeps warm-up idle through the first tool reply', async () => {
  const file = scratch();
  const input = new PassThrough(), output = new PassThrough();
  const lines = createInterface({ input: output });
  const replies = lines[Symbol.asyncIterator]();
  const shared = { authorize() {}, async enter() { return () => {}; } };
  let serving;
  try {
    const seed = await openSqliteAdapter(file.path, { capabilities: { documentCards: true } });
    try {
      await seed.uow.run(scope.owner, {}, tx => put(seed, tx, 'card', 'Petrel', 'A petrel dives.', embedding));
    } finally { await seed.close(); }
    const timer = timers(), events = [];
    output.on('data', line => {
      if (JSON.parse(line).id === 3) events.push('reply');
    });
    serving = serveStdio(input, output, { owner: scope.owner, database: file.path, provider: {
      owner: scope.owner, key: 'synthetic', clock: { ...localClock, monotonicMs: timer.now },
      authorize() {}, authorizeV2() {},
      sweep: { scope, callbacks: () => {
        events.push('open');
        return { now: timer.now, wallTime: timer.wallTime, jitter: () => 0,
          schedule(work, delay) {
            if (delay === 25) events.push('resumed');
            return timer.schedule(work, delay);
          },
          withState() { assert.fail('sweep should not dispatch'); } };
      } },
      async request() {
        const { storage } = await shared.runtime;
        const { prepareLexical } = storage.contextRead;
        storage.contextRead.prepareLexical = (...args) => {
          if (args[1].types.includes('memory')) events.push('warm');
          return prepareLexical(...args);
        };
        events.push('read started');
        await timer.step();
        events.push('read ended');
        return Response.json({ object: 'list', model, data: [{ index: 0, embedding: coordinates }] });
      },
    } }, { shared });
    let id = 0;
    const request = async (method, params) => {
      input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      const { value } = await replies.next();
      const reply = JSON.parse(value);
      assert.equal(reply.id, id);
      assert.ok(reply.result, JSON.stringify(reply.error));
      return reply.result;
    };
    await request('initialize');
    await request('tools/list');
    assert.deepEqual(events, []);
    const reply = await request('tools/call', { name: 'find_memory_candidates',
      arguments: { query, types: ['card'], intent: 'current' } });
    const result = JSON.parse(reply.content[0].text);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.deepEqual(events, ['open', 'read started', 'read ended', 'reply', 'resumed']);
    await timer.step();
    assert.ok(events.includes('warm'), 'warm-up resumes after the reply');
  } finally {
    input.end();
    try { await serving; }
    finally {
      lines.close();
      output.end();
      try { await (await shared.runtime)?.close(); }
      finally { file.remove(); }
    }
  }
});
