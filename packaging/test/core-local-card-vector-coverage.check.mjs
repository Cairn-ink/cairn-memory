import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { createLocalProvider, localClock } from '../core-local/local-provider.mjs';
import { seedFact } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { coreDigest } from '../../packages/core/src/index.mjs';
import { findCandidatesMethod } from '../../packages/core/src/service/context-read-find.mjs';
import { confirmInstalledUpgrade, legacyKeyedFixture, scalar, setupInstalledConsent,
  withInstalledMcp, withUpgradeInstallers } from '../../tools/testing/local-cutover-keyed-fixture.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';

const key = 'synthetic-card-vector-coverage-test';
const endpoint = 'https://api.openai.com/v1/embeddings';
const query = 'opal ledger';
const memoryBody = 'the silver cabinet stores a folded map.';
const correctedBody = 'the silver cabinet stores a rolled map.';
const target = { model: 'text-embedding-3-small', dimensions: 1536 };
const search = { query, types: ['memory', 'card'], intent: 'current', deadlineMs: 5000 };
const find = 'find_memory_candidates';
const read = 'read_memory_context';
const sources = ['sweep', find, read, 'save', 'correct', 'import', 'recall', 'other'];
const json = path => JSON.parse(readFileSync(path, 'utf8'));

function countingProvider(f) {
  const log = join(f.parent, 'coverage-posts.jsonl');
  const action = join(f.parent, 'coverage-operation');
  const clock = join(f.parent, 'coverage-sweep-clock');
  const preload = join(f.parent, 'coverage-provider.mjs');
  writeFileSync(log, '', { mode: 0o600 });
  writeFileSync(action, '', { mode: 0o600 });
  writeFileSync(clock, '0', { mode: 0o600 });
  writeFileSync(preload, `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const action = ${JSON.stringify(action)};
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/packaging/core-local/daemon-entry.mjs')) return result;
  const source = result.source.toString();
  const anchor = 'const timer = setTimeout(work, ms);';
  const wallTime = 'wallTime: () => Date.now()';
  assert.ok(source.includes(anchor) && source.includes(wallTime));
  return { ...result, source: "import { readFileSync } from 'node:fs';\\n" + source
    .replace(wallTime, \`wallTime: () => Number(readFileSync(${JSON.stringify(clock)}, 'utf8'))\`)
    .replace(anchor, \`
    const wake = ms === 1000 || ms >= 15000;
    const timer = wake ? setTimeout(() => {
      if (readFileSync(\${JSON.stringify(action)}, 'utf8') === 'sweep') work();
      else timer.refresh();
    }, 20) : setTimeout(work, ms);
  \`) };
} });

// Preserve the installed launch identity and make the detached worker use the stub.
const filename = fileURLToPath(import.meta.url);
const flag = process.execArgv.indexOf(filename);
assert.ok(flag > 0 && process.execArgv[flag - 1] === '--import');
process.execArgv.splice(flag - 1, 2);
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => spawn(command,
  args[0]?.endsWith('/daemon-worker.mjs') ? ['--import', filename, ...args] : args, options);
syncBuiltinESMExports();

globalThis.fetch = async (url, options) => {
  const source = readFileSync(action, 'utf8');
  const { model, input, dimensions } = JSON.parse(options.body);
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ source, url, method: options.method, input }) + '\\n');
  assert.ok(${JSON.stringify(sources)}.includes(source));
  assert.equal(url, ${JSON.stringify(endpoint)});
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, 'Bearer ' + ${JSON.stringify(key)});
  const vector = [1, ...Array(dimensions - 1).fill(0)];
  return Response.json({ object: 'list', model, data: input.map((_, index) => ({ index, embedding: vector })) });
};
`, { mode: 0o600 });
  return {
    preload,
    posts: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse),
    permitNextSweep: () => writeFileSync(clock, String(Number(readFileSync(clock, 'utf8')) + 60_000)),
    async during(source, work) {
      writeFileSync(action, source);
      try { return await work(); }
      finally { writeFileSync(action, ''); }
    },
  };
}

function assertCounters(candidate, f, posts) {
  const { provider_calls: series } = JSON.parse(f.run(candidate, ['daemon', 'status', '--local']));
  assert.equal(series.length, 1, 'one live provider counter series');
  const [{ counts }] = series;
  assert.deepEqual(counts.embeddings, Object.fromEntries(sources.map(source => [source, {
    sent: posts.filter(post => post.source === source).length, refused: 0, failed: 0,
  }])));
  return counts.embeddings;
}

async function assertNoQueryPosts(t, tool, observer, { keyless = false } = {}) {
  for (const name of [find, read]) {
    const offset = observer.posts().length;
    const lexical = await observer.during(name, () => tool(name, { ...search, semantic: false }));
    const implicit = await observer.during(name, () => tool(name, search));
    const explicit = await observer.during(name, () => tool(name, { ...search, semantic: true }));
    assert.equal(lexical.ok, true);
    assert.equal(implicit.ok, true);
    assert.deepEqual(implicit.value.items, lexical.value.items);
    if (keyless) assert.equal(explicit.error?.code, 'invalid_input');
    else {
      assert.equal(explicit.ok, true);
      assert.deepEqual(explicit.value.items, lexical.value.items);
    }
    const posts = observer.posts().slice(offset);
    t.diagnostic(JSON.stringify({ tool: name, posts: posts.length, explicit: explicit.error?.code ?? 'lexical' }));
    assert.deepEqual(posts, []);
  }
}

test('installed v2 keeps memory semantic while card coverage changes',
  { skip: process.platform !== 'linux', timeout: 180_000 }, async t => {
    await withUpgradeInstallers(async installers => {
      const { candidate } = installers;
      const { f, source, legacy } = await legacyKeyedFixture(installers, 'card-vector-coverage', { seed: false });
      await setupInstalledConsent(installers, f, key, 2);
      const { database } = confirmInstalledUpgrade(installers, f, source, legacy);
      const { ownerId: owner, projectId } = json(join(f.root, 'installation.json'));
      const scope = { owner, namespace: 'project\0' + projectId };
      const observer = countingProvider(f);
      const { storage, service: keyless, close } = await openStorage(database);
      const write = work => storage.uow.run(owner, { pauseLock: true }, work);
      const vectorCount = () => scalar(database, 'SELECT count(*) FROM cairn_document_card_vectors');
      const activeCount = () => scalar(database, "SELECT count(*) FROM cairn_document_cards WHERE state = 'active'");
      const memoryVectorCount = () => scalar(database, `SELECT count(*) FROM cairn_memories WHERE deleted = 0
        AND json_extract(body, '$.embedding.model') = 'text-embedding-3-small'
        AND json_array_length(body, '$.embedding.vector') = 1536`);
      const stop = () => assert.equal(JSON.parse(f.run(candidate, ['daemon', 'stop', '--local'])).still_running, 0);

      async function putCard(id, title, body) {
        const digest = await coreDigest(title + '\n\n' + body);
        await write(tx => storage.documentCards.put(tx, scope, {
          scope, id, title, body, contentHash: digest.value, origin: 'manual',
          date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
        }));
        return digest;
      }

      async function sweep(expectedVectors) {
        const offset = observer.posts().length;
        observer.permitNextSweep();
        await observer.during('sweep', async () => {
          const deadline = performance.now() + 5000;
          while (vectorCount() !== expectedVectors) {
            assert.ok(performance.now() < deadline, 'waiting for the installed card sweep');
            await delay(20);
          }
        });
        const posts = observer.posts().slice(offset);
        assert.equal(posts.length, 1, 'one sweep POST');
        assert.equal(posts[0].source, 'sweep');
        assert.equal(posts[0].method, 'POST');
        assertCounters(candidate, f, observer.posts());
      }

      try {
        await withInstalledMcp(f, async tool => {
          async function lookup(name, args, source = name) {
            const reply = await observer.during(source, () => tool(name, args));
            assert.equal(reply.ok, true, name + ' failed with ' + reply.error?.code);
            return reply.value;
          }

          const { memory } = await lookup('remember_memory', { content: memoryBody }, 'save');
          assert.equal(memoryVectorCount(), 1);
          assert.deepEqual(observer.posts(), [{ source: 'save', url: endpoint, method: 'POST', input: [memoryBody] }]);
          const memoryHit = [memory.id];

          async function stage(label, expectedPosts, lexicalCards, semanticMemories = [], semanticCards = [], input = search) {
            await t.test(label, async stage => {
              for (const name of [find, read]) await stage.test(name, async t => {
                const id = ref => name === read ? ref.id : ref.type === 'memory' ? ref.memoryId : ref.cardId;
                const ids = items => items.map(({ ref }) => id(ref)).sort();
                const semanticIds = [...semanticMemories, ...semanticCards].sort();
                let offset = observer.posts().length;
                const lexical = await lookup(name, { ...input, semantic: false });
                assert.deepEqual(observer.posts().slice(offset), []);
                assert.deepEqual(ids(lexical.items), lexicalCards);
                offset = observer.posts().length;
                const result = await lookup(name, input);
                const posts = observer.posts();
                const counters = assertCounters(candidate, f, posts);
                const issued = posts.slice(offset);
                // Compact memory-only reads return the body without a reference.
                const items = result.items.map(item => item.ref ? item :
                  { ref: { type: 'memory', id: item.body === memoryBody ? memory.id : item.body } });
                // The memory and at least one indexed card have no lexical match.
                const effective = name === find ? result.trace.effective :
                  ids(items).some(id => !lexicalCards.includes(id)) ? 'hybrid' : 'lexical';
                t.diagnostic(JSON.stringify({ stage: label, tool: name, posts: issued.length,
                  statusSent: counters[name].sent, effective, memory: items.some(({ ref }) => ref.type === 'memory'),
                  cards: name === find ? ids(items.filter(({ ref, channels }) => ref.type === 'card' && channels.semantic)) :
                    ids(items.filter(({ ref }) => ref.type === 'card' && !lexicalCards.includes(id(ref)))) }));
                assert.equal(issued.length, expectedPosts, 'query POST count');
                assert.equal(effective, semanticIds.length ? 'hybrid' : 'lexical');
                if (expectedPosts) assert.deepEqual(issued[0], { source: name, url: endpoint, method: 'POST', input: [query] });
                assert.deepEqual(ids(items), [...new Set([...lexicalCards, ...semanticIds])].sort());
                if (!expectedPosts) assert.deepEqual(name === find ? result.items : result, name === find ? lexical.items : lexical);
                if (name === find) {
                  assert.deepEqual(ids(result.items.filter(item => item.channels.semantic)), semanticIds);
                  assert.equal(result.channels.semantic.state === 'ready', semanticIds.length > 0);
                  if (input.types.includes('card')) assert.equal(result.coverage.byType.card.embedded, semanticCards.length || null);
                }
              });
            });
          }

          assert.equal(activeCount(), 0);
          assert.equal(vectorCount(), 0);
          await stage('zero cards', 1, [], memoryHit);
          await stage('zero cards memory-only', 1, [], memoryHit, [], { ...search, types: ['memory'] });

          await putCard('a', 'Opal ledger', 'The opal ledger sits in a blue cabinet.');
          await sweep(1);
          await putCard('b', 'Brass compass', 'The brass compass sits beside the clock.');
          assert.equal(activeCount(), 2);
          assert.equal(vectorCount(), 1);
          const readSet = { owner, namespaces: [scope.namespace], accessGenerations: [0] };
          await t.test('generic target lookup stays an existence check', () =>
            storage.uow.run(owner, { readOnly: true }, async tx => {
              assert.equal(await storage.contextRead.cardVectorsStored(tx, readSet, { target }), true);
              assert.equal(await storage.contextRead.cardVectorsStoredForTarget(tx, readSet, { target }), false);
            }));
          await stage('half embedded', 1, ['a'], memoryHit);
          await stage('half embedded card-only', 0, ['a'], [], [], { ...search, types: ['card'] });

          await sweep(2);
          await stage('all embedded', 1, ['a'], memoryHit, ['a', 'b']);

          await putCard('c', 'Green binder', 'The green binder contains the map.');
          assert.equal(activeCount(), 3);
          assert.equal(vectorCount(), 2);
          await stage('new card awaiting sweep', 1, ['a'], memoryHit);
          await sweep(3);
          await stage('new card swept', 1, ['a'], memoryHit, ['a', 'b', 'c']);

          await putCard('hidden', 'Hidden opal ledger', 'The opal ledger is hidden.');
          const db = new DatabaseSync(database);
          try {
            assert.equal(db.prepare("UPDATE cairn_document_cards SET state = 'hidden', hidden_reason = 'hidden' WHERE id = ?")
              .run('hidden').changes, 1);
          } finally { db.close(); }
          await putCard('forgotten', 'Forgotten opal ledger', 'The opal ledger is forgotten.');
          await write(tx => storage.documentCards.purgeById(tx, scope, 'forgotten', 'forgotten'));
          const digest = await putCard('withheld', 'Withheld opal ledger', 'The opal ledger is withheld from embeddings.');
          await seedFact(storage, { ...scope, kind: 'text', mode: 'exact', origin: 'forget', actionId: 'withhold-fixture-payload',
            text: { digests: [digest] } });
          assert.equal(activeCount(), 4, 'the payload-withheld card remains active');
          assert.equal(vectorCount(), 3);
          // The serving process publishes its small memory cache on commit after the external suppression write.
          const offset = observer.posts().length;
          const { memory: corrected } = await lookup('correct_memory',
            { memoryId: memory.id, expectedRevision: memory.revision, content: correctedBody }, 'correct');
          assert.deepEqual(observer.posts().slice(offset), [{ source: 'correct', url: endpoint, method: 'POST', input: [correctedBody] }]);
          await stage('hidden, forgotten and payload-withheld cards', 1, ['a', 'withheld'], [corrected.id], ['a', 'b', 'c']);

          assert.equal((await lookup('forget_memory', { memoryId: corrected.id, expectedRevision: corrected.revision })).forgotten, true);
          assert.equal(memoryVectorCount(), 0);
          await stage('complete cards without memories', 1, ['a', 'withheld'], [], ['a', 'b', 'c']);

          assert.equal((await keyless.save(scope, 'The attic contains a wicker basket.',
            { kind: 'mcp', client: null, sessionId: null })).status, 'saved');
          assert.equal(memoryVectorCount(), 0);
          const memoryOnly = { ...search, types: ['memory'] };
          await stage('unembedded memories and complete cards, memory-only', 0, [], [], [], memoryOnly);
          await stage('unembedded memories and complete cards, mixed', 1, ['a', 'withheld'], [], ['a', 'b', 'c']);

          await lookup('remember_memory', { content: 'A stool rests by the window.' }, 'save');
          assert.equal(memoryVectorCount(), 1);
          await stage('partial memories and complete cards, memory-only', 0, [], [], [], memoryOnly);
          await stage('partial memories and complete cards, mixed', 1, ['a', 'withheld'], [], ['a', 'b', 'c']);
          await putCard('d', 'Copper drawer', 'The copper drawer holds a spare key.');
          await stage('partial memories and incomplete cards', 0, ['a', 'withheld']);
          await sweep(4);
          await write(async tx => {
            for (const id of ['a', 'b', 'c', 'd', 'withheld']) {
              await storage.documentCards.purgeById(tx, scope, id, 'forgotten');
            }
          });
          assert.equal(activeCount(), 0);
          await stage('partial memories and no cards', 0, []);
        }, { key, preload: observer.preload, linkedCardMode: 'off' });
        stop();
        await t.test('v2 consent without a key', t =>
          withInstalledMcp(f, tool => assertNoQueryPosts(t, tool, observer, { keyless: true }), { preload: observer.preload }));
      } finally {
        try { stop(); }
        finally { await close(); }
      }

      await t.test('v1 consent with a key and stored memory vector', async t => {
        const { f, source, legacy } = await legacyKeyedFixture(installers, 'card-vector-coverage-v1', { seed: false });
        await setupInstalledConsent(installers, f, key, 1);
        const { database } = confirmInstalledUpgrade(installers, f, source, legacy);
        const observer = countingProvider(f);
        try {
          await withInstalledMcp(f, async tool => {
            const saved = await observer.during('save', () => tool('remember_memory', { content: memoryBody }));
            assert.equal(saved.ok, true);
            assert.deepEqual(observer.posts(), [{ source: 'save', url: endpoint, method: 'POST', input: [memoryBody] }]);
            assert.equal(scalar(database, "SELECT count(*) FROM cairn_memories WHERE json_array_length(body, '$.embedding.vector') = 1536"), 1);
            await assertNoQueryPosts(t, tool, observer);
          }, { key, preload: observer.preload });
        } finally {
          assert.equal(JSON.parse(f.run(candidate, ['daemon', 'stop', '--local'])).still_running, 0);
        }
      });
    });
  });

test('assembly starts the memory embedding before find and reuses its POST', async t => {
  const database = join(createTestWorkspace(t).path, 'assembly.sqlite');
  const scope = { owner: 'synthetic-owner', namespace: null };
  const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
  const posts = [];
  const provider = {
    owner: scope.owner, readKey: () => key, authorize() {}, authorizeV2() {},
    sweep: { scope, callbacks: () => ({}) },
    async request(url, options) {
      assert.equal(url, endpoint);
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.Authorization, 'Bearer ' + key);
      const { model, input, dimensions } = JSON.parse(options.body);
      posts.push(input);
      const vector = [1, ...Array(dimensions - 1).fill(0)];
      return Response.json({ object: 'list', model, data: input.map((_, index) => ({ index, embedding: vector })) });
    },
  };
  const { storage, service, close } = await openStorage(database, undefined, { provider });
  try {
    assert.equal((await service.save(scope, memoryBody, { kind: 'mcp', client: null, sessionId: null })).status, 'saved');
    assert.deepEqual(posts.splice(0), [[memoryBody]]);
    const { embedder: { model, dimensions }, embedV2, gate } = createLocalProvider({ ...provider, countTokens: () => 1 });
    const { memoryVectorsStoredForTarget } = storage.contextRead;
    const probe = options => storage.uow.run(scope.owner, { readOnly: true }, tx =>
      memoryVectorsStoredForTarget(tx, readSet, options));
    await t.test('missing memory target refuses with invalid_input', async () => {
      await assert.rejects(probe({ depth: 24 }), { code: 'invalid_input' });
    });
    await t.test('memory proof requires a usable target and available time', async () => {
      const target = { model, dimensions };
      assert.equal(await probe({ target, depth: 24 }), true);
      assert.equal(await probe({ target: { model, dimensions: dimensions - 1 }, depth: 24 }), false);
      assert.equal(await probe({ target, depth: 24, deadlineAtMs: 0 }), false);
    });
    const { lexical, cardVectorsStoredForTarget } = storage.contextRead;
    let lexicalTx, cardProbeTx;
    storage.contextRead.lexical = (tx, ...args) => {
      lexicalTx = tx;
      return lexical(tx, ...args);
    };
    storage.contextRead.cardVectorsStoredForTarget = (tx, ...args) => {
      cardProbeTx = tx;
      return cardVectorsStoredForTarget(tx, ...args);
    };
    const { startAssemblyEmbedding, findForAssembly } = findCandidatesMethod({
      storage, clock: localClock, gate, cardQueryTarget: { model, dimensions },
      embedQuery: { async embedQuery(_owner, query, options) {
        const [vector] = await embedV2([query], options, () => {});
        return { model, vector };
      } },
    });
    const options = { deadlineAtMs: performance.now() + 2000 };
    const memo = startAssemblyEmbedding(readSet, search, options);
    assert.ok(memo?.result, 'assembly must start the embedding before calling find');
    await memo.result;
    assert.deepEqual(posts, [[query]]);
    const { result } = await findForAssembly(readSet, search, options, memo);
    assert.ok(cardProbeTx, 'card coverage must be checked before using the channel');
    assert.equal(cardProbeTx, lexicalTx);
    assert.equal(result.channels.semantic.state, 'ready');
    assert.deepEqual(result.items.filter(item => item.channels.semantic).map(({ ref }) => ref.type), ['memory']);
    assert.deepEqual(posts, [[query]], 'assembly and find must share one query POST');
  } finally { await close(); }
});
