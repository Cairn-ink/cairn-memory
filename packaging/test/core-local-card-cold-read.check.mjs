import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import test from 'node:test';
import { createSqliteAdapter, openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { openStorage } from '../../packages/adapter-sqlite/src/schema/open.mjs';
import { scratch, sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { fetchForAssembly } from '../../packages/core/src/service/context-read-assembly-evidence.mjs';
import { findCandidatesMethod } from '../../packages/core/src/service/context-read-find.mjs';
import { readContextMethod } from '../../packages/core/src/service/context-read.mjs';
import { createMemoryService } from '../../packages/core/src/service/index.mjs';
import { createLocalProvider, localClock } from '../core-local/local-provider.mjs';
import { localProviderProfile } from '../core-local/provider-config.mjs';
import { callTool, formatBlock } from '../core-local/wire-tools.mjs';

const find = 'find_memory_candidates', read = 'read_memory_context';
const scope = { owner: 'owner', namespace: 'personal\0' };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const selection = { types: ['memory', 'card'], intent: 'current' };
const query = 'petrel';
const cardCount = 215;
const { embedder: { model, dimensions } } = createLocalProvider({});
const target = { model, dimensions };
const coordinates = [1, ...Array(dimensions - 1).fill(0)];
const embedding = { model, vector: Float32Array.from(coordinates, (_, i) => Number(i === 1)) };
const capabilities = { contextRead: true, documentCards: true, semanticRetrieval: true };
const source = { kind: 'import', client: null, sessionId: null };
const count = text => Math.ceil(text.length / 4);

function insertMemory(storage, tx, i) {
  const text = `Petrel observation number ${i} records a dive for fish.`;
  return storage.memories.insert(tx, scope, { text, textHash: 'sha256:' + sha256(text.toLowerCase()),
    kind: 'fact', origin: 'explicit', confidence: 1, source, embedding: { model, vector: coordinates } }, [], i + 1);
}

async function seed(path) {
  const storage = await openSqliteAdapter(path, { capabilities });
  try {
    await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
      for (let i = 0; i < 12; i++) await insertMemory(storage, tx, i);
      for (let i = 0; i < cardCount; i++) {
        const id = `card-${String(i).padStart(3, '0')}`;
        const words = Array.from({ length: i % 8 === 0 ? 5000 : 640 }, (_, j) =>
          ((i === 0 ? j : j % 127) + 10).toString(36).padStart(3, '0'));
        const body = words.join(' ');
        await storage.documentCards.put(tx, scope, { id, scope, origin: 'manual', title: i % 71 === 0 ? 'Petrel' : 'Weather',
          body, contentHash: sha256(body), date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] }, embedding);
      }
    });
  } finally { await storage.close(); }
}

async function exercise(path, { version = 2, key = 'synthetic', charge = 16, seedMemory = true, cardRankMs = 0, run }) {
  const file = scratch();
  let close;
  try {
    copyFileSync(path, file.path);
    const backend = await openStorage(file.path);
    close = backend.close;
    let time = 0, scanned = 0;
    const clock = { ...localClock, monotonicMs: () => time };
    const storage = createSqliteAdapter({ ...backend, port(tx, owner, options, work) {
      return backend.port(tx, owner, options, db => work({
        ...db,
        prepare(sql) {
          const statement = db.prepare(sql);
          if (sql.includes('c LEFT JOIN cairn_document_card_vectors')) {
            return { *iterate(...args) {
              for (const row of statement.iterate(...args)) { scanned++; time += charge; yield row; }
            } };
          }
          if (sql.includes('SELECT id, revision, title, body FROM cairn_document_cards')) {
            return { *iterate(...args) {
              for (const row of statement.iterate(...args)) { time += 2; yield row; }
            } };
          }
          return statement;
        },
      }));
    } }, { capabilities, monotonicMs: clock.monotonicMs });
    close = storage.close;
    // A small memory commit publishes its vector cache synchronously. Card
    // indexes remain cold, and the test does not depend on a background timer.
    if (seedMemory) await storage.uow.run(scope.owner, {}, tx => insertMemory(storage, tx, 12));
    if (cardRankMs) {
      const { cardVector } = storage.contextRead;
      storage.contextRead.cardVector = async (...args) => {
        const result = await cardVector(...args);
        if (args[4] > 0) time += cardRankMs;
        return result;
      };
    }
    const posts = [];
    const ports = createLocalProvider({ owner: scope.owner, key, clock, countTokens: count,
      authorize() {}, authorizeV2() {},
      async request(url, options) {
        assert.equal(url, localProviderProfile.endpoint + 'embeddings');
        assert.equal(options.method, 'POST');
        const { input } = JSON.parse(options.body);
        posts.push(input);
        return Response.json({ object: 'list', model, data: [{ index: 0, embedding: coordinates }] });
      },
    });
    const { vector: _vector, ...lexicalStorage } = storage;
    const service = createMemoryService({ storage: { ...lexicalStorage,
      capabilities: { ...storage.capabilities, semanticRetrieval: false } },
      ...ports, config: {}, contextReadCounter: { count }, contextReadFormat: formatBlock });
    if (version === 2) {
      const { findCandidates, findForAssembly, startAssemblyEmbedding } = findCandidatesMethod({
        storage, clock, gate: ports.gate, cardQueryTarget: target,
        embedQuery: { async embedQuery(_owner, text, options) {
          const [vector] = await ports.embedV2([text], options, () => {});
          return { vector, model };
        } },
      });
      Object.assign(service, { findCandidates, readContext: readContextMethod({ storage, clock, find: findForAssembly,
        startEmbedding: startAssemblyEmbedding, fetch: fetchForAssembly(storage), counter: { count }, format: formatBlock }) });
    }
    const call = async (name, input = selection) => {
      const output = await callTool(service, scope, { issue: () => null }, name, { ...input, query });
      const result = JSON.parse(output.content[0].text);
      const diagnostics = Object.values(output._meta ?? {}).find(value => value?.candidates);
      return { result, diagnostics: name === find ? result.value : diagnostics?.candidates,
        items: name === find ? result.value?.items ?? [] : diagnostics?.items ?? [] };
    };
    await run({ call, posts, storage, scanned: () => scanned });
  } finally {
    try { await close?.(); }
    finally { file.remove(); }
  }
}

function assertMemory({ result, diagnostics, items }) {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.ok(items.some(({ ref }) => ref.type === 'memory'), `card work must leave time to deliver a memory (got ${items.length} items)`);
  assert.ok(diagnostics.coverage.byType.memory.indexed > 0);
}

test('cold card work leaves the installed read pair time for memory', async t => {
  const fixture = scratch();
  try {
    await seed(fixture.path);
    for (const name of [find, read]) {
      await t.test(name, () => exercise(fixture.path, { async run({ call, posts }) {
        const first = await call(name);
        assertMemory(first);
        assert.equal(first.diagnostics.coverage.status, 'partial');
        assert.ok(first.diagnostics.coverage.maintenance.cardPendingUnits > 0);
        assert.equal(first.diagnostics.coverage.byType.card.indexed, null);
        assert.deepEqual(posts, [[query]]);

        for (let attempts = 2; attempts <= 100; attempts++) {
          const result = await call(name);
          assert.equal(posts.length, attempts);
          if (result.diagnostics?.coverage.status === 'complete' &&
              result.diagnostics.coverage.byType.card?.embedded === cardCount) {
            assert.equal(result.diagnostics.coverage.byType.card.indexed, cardCount);
            assert.ok(result.items.some(({ ref }) => ref.type === 'card'));
            t.diagnostic(`${name} complete after ${attempts} reads`);
            return;
          }
          assertMemory(result);
        }
        assert.fail('card coverage did not complete within 100 reads');
      } }));
    }
    await t.test('card-only cold, keyless and version one send no query', async () => {
      await exercise(fixture.path, { async run({ call, posts }) {
        const { result, diagnostics } = await call(find, { ...selection, types: ['card'] });
        assert.equal(result.ok, true);
        assert.equal(diagnostics.coverage.byType.card?.embedded, null);
        assert.deepEqual(posts, []);
      } });
      for (const options of [{ key: null }, { version: 1 }]) {
        await exercise(fixture.path, { ...options, async run({ call, posts }) {
          for (const name of [find, read]) assertMemory(await call(name));
          assert.deepEqual(posts, []);
        } });
      }
    });
  } finally { fixture.remove(); }
});

test('a warm card coverage proof never scans the card inventory', async () => {
  const fixture = scratch();
  try {
    await seed(fixture.path);
    await exercise(fixture.path, { charge: 0, async run({ storage, call, scanned, posts }) {
      await storage.contextRead.prepareLexical(readSet, selection, {});
      const warmed = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
        storage.contextRead.cardVector(tx, readSet, embedding.vector, model, 0, {}));
      assert.deepEqual(warmed.coverage, { eligible: cardCount, embedded: cardCount, complete: true });
      const before = scanned();
      assert.equal(before, cardCount);
      for (const name of [find, read]) {
        const result = await call(name);
        assert.equal(result.result.ok, true);
        assert.equal(result.diagnostics.coverage.byType.card.embedded, cardCount, name);
        assert.equal(scanned(), before, 'a warm read must use the snapshot for the coverage proof');
      }
      assert.deepEqual(posts, [[query], [query]]);
    } });
  } finally { fixture.remove(); }
});

test('a card-vector timeout restores the memory shortlist for both context tools', async t => {
  const fixture = scratch();
  try {
    const storage = await openSqliteAdapter(fixture.path, { capabilities });
    try {
      const text = 'A petrel dives for fish.';
      await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
        await storage.memories.insert(tx, scope, { text, textHash: 'sha256:' + sha256(text.toLowerCase()),
          kind: 'fact', origin: 'explicit', confidence: 1, source, embedding: null }, [], 1);
        for (let i = 0; i < 48; i++) {
          const title = i < 24 ? 'Petrel' : 'Weather';
          const body = `${title} observations. `.repeat(20);
          await storage.documentCards.put(tx, scope, { id: `card-${i}`, scope, origin: 'manual', title,
            body, contentHash: sha256(body), date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] }, embedding);
        }
      });
    } finally { await storage.close(); }

    for (const name of [find, read]) {
      await t.test(name, () => exercise(fixture.path, { seedMemory: false, charge: 0, cardRankMs: 250,
        async run({ storage, call, posts }) {
          await storage.contextRead.prepareLexical(readSet, selection, {});
          const lexical = await call(find, { ...selection, semantic: false });
          assert.equal(lexical.diagnostics.coverage.byType.card.indexed, 48);
          assert.ok(lexical.items.length && lexical.items.every(({ ref }) => ref.type === 'card'));

          const result = await call(name);
          assert.equal(result.result.ok, true, JSON.stringify(result.result.error));
          assert.deepEqual(posts, [[query]]);
          assert.equal(result.diagnostics.coverage.status, 'partial');
          assert.deepEqual(result.diagnostics.channels.semantic, { state: 'timeout', causes: ['timeout'] });
          assert.deepEqual(result.items.map(({ ref }) => ref.type), ['memory']);
          assert.equal(result.diagnostics.coverage.byType.card.indexed, null);
          assert.equal(result.diagnostics.coverage.byType.card.embedded, null);
        },
      }));
    }
  } finally { fixture.remove(); }
});
