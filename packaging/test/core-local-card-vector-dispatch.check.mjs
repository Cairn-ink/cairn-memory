import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadavg } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { coreDigest } from '../../packages/core/src/index.mjs';
import { DOCUMENT_CARD_SEARCH_TEXT_VERSION } from '../../packages/core/src/routing/index.mjs';
import { scopeKey } from '../../packages/adapter-sqlite/src/storage-values.mjs';
import { seedFact } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { claude, confirm, legacyFixture, operator, readJSON, setup } from '../../packages/setup/test/local-cutover-fix-support.mjs';
import { withInstalledMcp } from '../../tools/testing/local-cutover-keyed-fixture.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { createLocalProvider } from '../core-local/local-provider.mjs';

const key = 'synthetic-card-vector-dispatch';
const endpoint = 'https://api.openai.com/v1/embeddings';
const model = 'text-embedding-3-small';
const dimensions = 1536;
const bytes = Buffer.alloc(dimensions * 4);
bytes.writeFloatLE(1);
const query = 'headland';
const memory = 'the synthetic headland stands above the ocean.';
const source = { kind: 'mcp', client: null, sessionId: null };
const unitMethods = ['findCandidates', 'readContext'];
const wireMethods = ['find_memory_candidates', 'read_memory_context'];
const kinds = [['memory'], ['memory', 'card']];
const args = types => ({ query, types, intent: 'current' });
const readSet = scope => ({ owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] });

function synthetic(requests) {
  return async (url, options) => {
    requests.push({ url, method: options.method, authorization: options.headers.Authorization, body: JSON.parse(options.body) });
    assert.equal(url, endpoint);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer ' + key);
    const { model, input, dimensions } = JSON.parse(options.body);
    return Response.json({ object: 'list', model,
      data: input.map((_, index) => ({ index, embedding: [1, ...Array(dimensions - 1).fill(0)] })) });
  };
}

async function seedCard(runtime, scope, id = 'headland-card', body = 'A synthetic headland card.') {
  const { documentCards: cards, uow } = runtime.storage;
  const card = { scope, id, origin: 'manual', title: 'Headland', body,
    contentHash: id + '-hash', date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  await uow.run(scope.owner, { pauseLock: true }, tx => cards.put(tx, scope, card));
  return card;
}

async function withhold(runtime, card) {
  return seedFact(runtime.storage, { ...card.scope, kind: 'text', mode: 'exact', origin: 'forget',
    actionId: 'withhold-' + card.id, text: { digests: [await coreDigest(card.title + '\n\n' + card.body)] } });
}

function fixtureVector(database, card, changes = {}, second) {
  const db = new DatabaseSync(database);
  try {
    db.exec('PRAGMA ignore_check_constraints = ON; DELETE FROM cairn_document_card_vectors');
    const insert = db.prepare('INSERT INTO cairn_document_card_vectors VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    if (card) insert.run(...scopeKey(card.scope), card.id, changes.model ?? model,
      changes.version ?? DOCUMENT_CARD_SEARCH_TEXT_VERSION, changes.hash ?? card.contentHash,
      changes.dimensions ?? dimensions, changes.bytes ?? bytes);
    if (second) insert.run(...scopeKey(second.scope), second.id, model, DOCUMENT_CARD_SEARCH_TEXT_VERSION,
      second.contentHash, dimensions, bytes);
  } finally { db.close(); }
}

const invalidVectors = [
  ['wrong model', { model: 'synthetic-other-model' }],
  ['wrong dimension', { dimensions: 1 }],
  ['stale hash', { hash: 'outdated-headland-hash' }],
  ['corrupt bytes', { bytes: Buffer.from([1, 2, 3]) }],
];

async function until(check) {
  const deadline = performance.now() + 30_000;
  while (!check()) {
    assert.ok(performance.now() < deadline, 'sweep did not complete');
    await wait(10);
  }
}

// A permitted installed sweep tick can end without writing state: it loses the
// 25 ms state-lock window, reaches its 2 s deadline, or yields to a foreground
// call. It then re-arms a permit-gated timer, so grant one more permit once the
// last one was consumed and no state write followed within 2.5 s.
async function untilSwept(observer, check) {
  observer.tick();
  const deadline = performance.now() + 30_000;
  let consumedAt;
  while (!check()) {
    assert.ok(performance.now() < deadline, 'sweep did not complete');
    if (observer.permitted()) consumedAt = undefined;
    else if ((consumedAt ??= performance.now()) + 2_500 < performance.now()) {
      observer.tick();
      consumedAt = undefined;
    }
    await wait(10);
  }
  // A retry granted just before a late write would otherwise start a sweep in
  // the next sampled window.
  observer.withdraw();
}

for (const refusal of ['v2 authority', 'fresh key', 'pause']) {
  for (const method of [...unitMethods, 'sweep']) {
    test('dispatch rechecks ' + refusal + ' after ' + method + ' preflight', async t => {
      const database = join(createTestWorkspace(t).path, 'dispatch.sqlite');
      const scope = { owner: 'synthetic-owner', namespace: null };
      const requests = [];
      let armed = false, qualified = false, entered = false, calls = 0, tick, completed = false;
      const runtime = await openStorage(database, undefined, { provider: {
        owner: scope.owner, readKey: () => armed && refusal === 'fresh key' ? null : key, request: synthetic(requests),
        async authorize() {
          if (!armed) return;
          entered = true;
          if (refusal === 'pause') {
            armed = false;
            await runtime.storage.uow.run(scope.owner, { pauseLock: true }, tx => runtime.storage.pause.set(tx, scope.owner, true));
          }
        },
        async authorizeV2() {
          if (armed && refusal === 'v2 authority' && (method !== 'sweep' || ++calls > 1)) {
            throw Object.assign(new Error('v2 was revoked'), { code: 'card_vector_dispatch_refused' });
          }
        },
        sweep: { scope, callbacks: () => ({
          now: () => performance.now(), wallTime: () => 0, jitter: () => 0,
          schedule(work, delay) {
            if (delay === 1000) tick = work;
            return () => {};
          },
          async withState(_options, work) {
            await work({ after: null, failures: 0, nextAt: 0 }, () => {});
            completed = true;
          },
        }) },
      } });
      t.after(() => runtime.close());
      const card = await seedCard(runtime, scope);
      if (method === 'sweep') {
        armed = true;
        runtime.sweep.afterReply();
        tick();
        await until(() => completed);
      } else {
        fixtureVector(database, card);
        const { contextRead } = runtime.storage;
        const preflight = contextRead.cardVectorsStoredForTarget;
        contextRead.cardVectorsStoredForTarget = async (...params) => {
          qualified = await preflight.call(contextRead, ...params);
          return qualified;
        };
        armed = true;
        await runtime.service[method](readSet(scope), args(['memory', 'card']));
        assert.equal(qualified, true, 'SQLite must establish a usable vector before the refusal');
      }
      assert.equal(entered, true, 'the real embedder must reach provider authorization');
      assert.deepEqual(requests, []);
    });
  }
}

test('qualified preflight requires a target and refuses invalid card vectors through both reads', async t => {
  const database = join(createTestWorkspace(t).path, 'qualified.sqlite');
  const scope = { owner: 'synthetic-owner', namespace: null };
  const requests = [];
  const runtime = await openStorage(database, undefined, { provider: {
    owner: scope.owner, readKey: () => key, authorize: async () => {}, authorizeV2: async () => {},
    request: synthetic(requests), sweep: { scope, callbacks: () => ({}) },
  } });
  t.after(() => runtime.close());
  assert.equal((await runtime.service.save(scope, memory, source)).status, 'saved');
  assert.equal(requests.length, 1);
  requests.length = 0;
  const card = await seedCard(runtime, scope);
  const foreign = await seedCard(runtime, { ...scope, namespace: 'foreign' }, 'foreign-headland');
  const storage = runtime.storage;
  const lookup = storage.contextRead.cardVectorsStoredForTarget;
  fixtureVector(database, card);
  await t.test('missing card target refuses with a code and leaves memory semantic available', async () => {
    await assert.rejects(storage.uow.run(scope.owner, { readOnly: true }, tx =>
      lookup(tx, readSet(scope), {})), { code: 'invalid_input' });
    storage.contextRead.cardVectorsStoredForTarget = (tx, set, { target, ...call }) => lookup(tx, set, call);
    try {
      await verify(false);
    } finally { storage.contextRead.cardVectorsStoredForTarget = lookup; }
  });

  async function verify(cardQualified) {
    for (const method of unitMethods) {
      for (const types of [...kinds, ['card']]) {
        const memorySelected = types.includes('memory');
        const result = await runtime.service[method](readSet(scope), args(types));
        assert.ok(method === 'findCandidates' ? result.items.length : result.diagnostics.items.length);
        const expected = memorySelected || cardQualified ? [[query]] : [];
        assert.deepEqual(requests.splice(0).map(send => send.body.input), expected);
      }
    }
  }
  await t.test('a qualified card permits a single shared POST', () => verify(true));
  for (const [label, changes] of invalidVectors) {
    await t.test(label, async () => {
      fixtureVector(database, card, changes);
      await verify(false);
    });
  }
  await t.test('foreign scope', async () => {
    fixtureVector(database, foreign);
    await verify(false);
  });
  await t.test('withheld payload', async () => {
    await withhold(runtime, card);
    fixtureVector(database, card);
    await verify(false);
  });
});

test('refused v2 embedding attempts preserve the shared daily allowance', async () => {
  const requests = [];
  let allowed = false;
  const provider = createLocalProvider({
    key, owner: 'synthetic-owner', authorize() {}, authorizeV2() {
      if (!allowed) throw Object.assign(new Error('refused'), { code: 'card_vector_dispatch_refused' });
    }, countTokens: () => 1, request: synthetic(requests),
  });
  const texts = Array(50).fill('x'.repeat(4984));
  const options = { deadlineAtMs: Infinity };
  for (let i = 0; i < 200; i++) {
    await assert.rejects(provider.embedV2(texts, options, () => {}), { code: 'card_vector_dispatch_refused' });
  }
  assert.equal(requests.length, 0);
  allowed = true;
  await provider.embedder.embed([query], options);
  assert.deepEqual(requests.map(send => send.body.input), [[query]]);
});

function installedObserver(f, stateFile) {
  const log = join(f.parent, 'provider-calls');
  const permit = join(f.parent, 'allow-sweep');
  const resets = join(f.parent, 'reset-observations');
  const providerDelay = join(f.parent, 'provider-delay');
  const preload = join(f.parent, 'installed-provider.mjs');
  const lockFile = stateFile.replace(/\.json$/u, '.lock');
  writeFileSync(log, '');
  writeFileSync(resets, '');
  writeFileSync(providerDelay, '0');
  writeFileSync(preload, `
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url, method: options.method,
    key: options.headers.Authorization === 'Bearer ' + ${JSON.stringify(key)}, inputs: body.input }) + '\\n');
  const ms = Number(readFileSync(${JSON.stringify(providerDelay)}, 'utf8'));
  if (ms) await wait(ms);
  const { model, input, dimensions } = body;
  return Response.json({ object: 'list', model,
    data: input.map((_, index) => ({ index, embedding: [1, ...Array(dimensions - 1).fill(0)] })) });
};
const rename = fs.rename;
fs.rename = (from, to) => {
  if (to === ${JSON.stringify(stateFile)}) {
    appendFileSync(${JSON.stringify(resets)}, JSON.stringify({
      held: existsSync(${JSON.stringify(lockFile)}), state: JSON.parse(readFileSync(from, 'utf8')),
    }) + '\\n');
  }
  return rename(from, to);
};
syncBuiltinESMExports();
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/packaging/core-local/daemon-entry.mjs')) return result;
  const source = result.source.toString();
  const anchor = 'const timer = setTimeout(work, ms);';
  assert.ok(source.includes(anchor));
  return { ...result, source: "import { existsSync, unlinkSync } from 'node:fs';\\n" + source.replace(anchor, \`
    const timer = setTimeout(() => {
      if ([1000, 15000, 60000].includes(ms)) {
        if (!existsSync(${JSON.stringify(permit)})) { timer.refresh(); return; }
        unlinkSync(${JSON.stringify(permit)});
      }
      work();
    }, [1000, 15000, 60000].includes(ms) ? 20 : ms);
  \`) };
} });
`, { mode: 0o600 });
  const lines = file => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  return { preload, requests: () => lines(log), resets: () => lines(resets),
    delay(ms) { writeFileSync(providerDelay, String(ms)); },
    tick() { writeFileSync(permit, '', { mode: 0o600 }); },
    permitted() { return existsSync(permit); },
    withdraw() { try { unlinkSync(permit); } catch (error) { if (error.code !== 'ENOENT') throw error; } } };
}

async function latency(t, start, consent, v2, observer) {
  const v1 = v2.replace('"version":2', '"version":1').replace('baseline-v2', 'baseline-v1');
  for (const [label, delay, keyed] of [['no provider', 0, false], ['0 ms', 0, true],
    ['200 ms', 200, true], ['over cutoff', 650, true]]) {
    observer.delay(delay);
    writeFileSync(consent, v1);
    const options = keyed ? { key } : {};
    await start(async first => {
      writeFileSync(consent, v2);
      await start(async second => {
        for (const method of wireMethods) {
          const input = { ...args(['memory']), deadlineMs: 1000 };
          const samples = [[], []];
          const measure = async arm => {
            const begin = performance.now();
            const reply = await (arm === 0 ? first : second)(method, input);
            samples[arm].push(performance.now() - begin);
            assert.equal(reply.ok, true);
            return reply.value.items.map(({ ref }) => ref.id ?? ref.memoryId);
          };
          await first(method, input);
          await second(method, input);
          for (let i = 0; i < 100; i++) {
            const first = await measure(i % 2);
            const second = await measure((i + 1) % 2);
            if (!keyed || delay > 500) assert.deepEqual(first, second);
          }
          for (const [arm, values] of samples.entries()) {
            values.sort((a, b) => a - b);
            t.diagnostic(JSON.stringify({ latency: label, method, consent: arm + 1, n: values.length,
              p50: Number(values[49].toFixed(2)), p95: Number(values[94].toFixed(2)),
              overBudget: values.filter(ms => ms > 1000).length, load: loadavg() }));
          }
        }
      }, options);
    }, options);
  }
  observer.delay(0);
}

test('installed negative matrix, live consent revocation and locked sweep-state recovery',
  { skip: !['linux', 'darwin'].includes(process.platform), timeout: 300_000 }, async t => {
    const f = await legacyFixture(t);
    operator(f, [...setup, '--agree-card-embeddings'], { env: { OPENAI_API_KEY: key } });
    operator(f, confirm);
    operator(f, setup);
    const { ownerId: owner, projectId: project, migration } = readJSON(join(f.root, 'installation.json'));
    const scope = { owner, namespace: 'personal\0' };
    assert.equal(project, null);
    const database = claude(f).args[2];
    const maintenance = join(f.root, '.cutover-' + migration.cutover.id);
    const consent = join(maintenance, 'provider-consent.json');
    const v2 = readFileSync(consent, 'utf8');
    assert.equal(JSON.parse(v2).version, 2);
    const { dev, ino } = statSync(database, { bigint: true });
    const state = join(maintenance, 'card-vectors-' + dev + '-' + ino + '.json');
    const observer = installedObserver(f, state);
    const installation = { ...f, environment: f.env };
    const start = (work, options = { key }) => withInstalledMcp(installation, work, { preload: observer.preload, ...options });
    const memoryQuery = types => Number(types.includes('memory'));
    const queryKinds = [...kinds, ['card']];
    async function verify(tool, expectation, typesList = kinds, input = {}) {
      for (const method of wireMethods) {
        for (const types of typesList) {
          const before = observer.requests().length;
          const response = await tool(method, { ...args(types), ...input });
          assert.equal(response.ok, true, JSON.stringify(response));
          const expected = typeof expectation === 'function' ? expectation(types) : expectation;
          assert.deepEqual(observer.requests().slice(before), Array.from({ length: expected },
            () => ({ url: endpoint, method: 'POST', key: true, inputs: [query] })), method + ' ' + types.join('+'));
        }
      }
    }
    const runtime = await openStorage(database, undefined);
    let card, second, foreign;
    try {
      card = await seedCard(runtime, scope);
      second = await seedCard(runtime, scope, 'headland-card-two', 'A second synthetic headland card.');
      foreign = await seedCard(runtime, { ...scope, namespace: 'project\0foreign' }, card.id);
    } finally { await runtime.close(); }
    await start(async tool => {
      assert.equal((await tool('remember_memory', { content: memory })).ok, true);
      assert.deepEqual(observer.requests().at(-1).inputs, [memory]);
      await t.test('empty card vector store with a usable memory vector', async () =>
        verify(tool, memoryQuery, queryKinds));
      fixtureVector(database, card, {}, second);
      await t.test('positive control and no-send modes', async () => {
        await verify(tool, 1, queryKinds);
        await verify(tool, 0, kinds, { semantic: false });
        await verify(tool, 0, kinds, { intent: 'history' });
        const lexical = await tool(wireMethods[0], { ...args(['memory']), semantic: false });
        const refs = lexical.value.items.slice(0, 1).map(item => item.ref);
        assert.equal(refs.length, 1);
        const before = observer.requests().length;
        const evidence = await tool('fetch_memory_candidate_evidence', { refs, intent: 'current' });
        assert.equal(evidence.ok, true, JSON.stringify(evidence));
        assert.equal(observer.requests().length, before);
      });
      for (const [label, changes] of invalidVectors) {
        await t.test(label, async () => {
          fixtureVector(database, card, changes, second);
          await verify(tool, memoryQuery, queryKinds);
        });
      }
      await t.test('foreign scope', async () => {
        fixtureVector(database, foreign, {}, second);
        await verify(tool, memoryQuery, queryKinds);
      });
      await t.test('live v2 to v1 revocation', async () => {
        fixtureVector(database, card, {}, second);
        writeFileSync(consent, v2.replace('"version":2', '"version":1').replace('baseline-v2', 'baseline-v1'));
        try { await verify(tool, 0); }
        finally { writeFileSync(consent, v2); }
      });

      await t.test('resets malformed and invalid sweep state under the lock and indexes a backlog', async () => {
        const binding = JSON.stringify([scope.owner, scope.namespace, model, dimensions]);
        for (const invalid of ['{\n', JSON.stringify({ binding, nextAt: -1, after: null, failures: 8 }) + '\n']) {
          fixtureVector(database, undefined);
          writeFileSync(state, invalid, { mode: 0o600 });
          const observed = observer.resets().length;
          const before = observer.requests().length;
          await untilSwept(observer, () => observer.resets().length >= observed + 2);
          assert.deepEqual(observer.resets()[observed], { held: true, state: { binding, after: null, failures: 0, nextAt: 0 } });
          assert.equal(observer.requests().length, before + 1);
          assert.equal(observer.requests()[before].inputs.length, 2);
        }
        const before = observer.requests().length;
        const observed = observer.resets().length;
        const stored = readJSON(state);
        writeFileSync(state, JSON.stringify({ ...stored, nextAt: 0 }) + '\n');
        await untilSwept(observer, () => observer.resets().length > observed);
        assert.equal(observer.resets().at(-1).state.failures, 0);
        assert.equal(observer.requests().length, before);
      });
      await t.test('lexical and hybrid cursor continuation share the same dispatch gate', async () => {
        for (const semantic of [false, true]) {
          const before = observer.requests().length;
          const input = { ...args(['card']), limit: 1, semantic };
          const first = await tool(wireMethods[0], input);
          const cursor = first.value?.nextCursor;
          assert.ok(cursor, JSON.stringify(first));
          const next = await tool(wireMethods[0], { ...input, cursor });
          assert.equal(next.ok, true, JSON.stringify(next));
          assert.notDeepEqual(next.value.items, first.value.items);
          assert.equal(observer.requests().length, before + 2 * Number(semantic));
          if (semantic) {
            fixtureVector(database, undefined);
            const stale = await tool(wireMethods[0], { ...input, cursor });
            assert.equal(stale.error?.code, 'cursor_stale');
            assert.equal(observer.requests().length, before + 2);
          }
        }
      });
    });

    if (process.env.CAIRN_CVD2_LATENCY === '1') {
      fixtureVector(database, card);
      await latency(t, start, consent, v2, observer);
    }

    await t.test('no record or no key', async () => {
      fixtureVector(database, card, {}, second);
      await start(tool => verify(tool, 0), {});
      unlinkSync(consent);
      try { await start(tool => verify(tool, 0)); }
      finally { writeFileSync(consent, v2, { mode: 0o600 }); }
    });
    await t.test('withheld payload', async () => {
      const runtime = await openStorage(database, undefined);
      try {
        await withhold(runtime, second);
        fixtureVector(database, card, {}, second);
        await start(tool => verify(tool, 1, [['card']]));
        await withhold(runtime, card);
      } finally { await runtime.close(); }
      fixtureVector(database, card, {}, second);
      await start(async tool => {
        // Publish the memory cache in this serving process before the census.
        assert.equal((await tool('remember_memory', { content: 'A second synthetic memory.' })).ok, true);
        await verify(tool, memoryQuery, queryKinds);
      });
    });
    await t.test('physical v9 with v2', async () => {
      const db = new DatabaseSync(database);
      try { db.exec('DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance; DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9'); }
      finally { db.close(); }
      const requests = observer.requests().length;
      const resets = observer.resets().length;
      await start(tool => verify(tool, memoryQuery, queryKinds));
      assert.equal(observer.requests().length, requests + wireMethods.length * kinds.length);
      assert.equal(observer.resets().length, resets);
    });
  });
