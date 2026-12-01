import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { seedFact } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { coreDigest } from '../../packages/core/src/index.mjs';
import { confirmInstalledUpgrade, legacyKeyedFixture, scalar, setupInstalledConsent,
  withInstalledMcp, withUpgradeInstallers } from '../../tools/testing/local-cutover-keyed-fixture.mjs';

const key = 'synthetic-card-vector-coverage-test';
const endpoint = 'https://api.openai.com/v1/embeddings';
const query = 'opal ledger';
const search = { query, types: ['card'], intent: 'current' };
const find = 'find_memory_candidates';
const read = 'read_memory_context';
const cardSources = ['sweep', find, read];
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
  assert.ok(${JSON.stringify(cardSources)}.includes(source));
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
  const sources = [...cardSources, 'save', 'correct', 'import', 'recall', 'other'];
  assert.deepEqual(counts.embeddings, Object.fromEntries(sources.map(source => [source, {
    sent: posts.filter(post => post.source === source).length, refused: 0, failed: 0,
  }])));
  return counts.embeddings;
}

test('installed v2 query dispatch requires complete visible card-vector coverage',
  { skip: process.platform !== 'linux', timeout: 180_000 }, async t => {
    await withUpgradeInstallers(async installers => {
      const { candidate } = installers;
      const { f, source, legacy } = await legacyKeyedFixture(installers, 'card-vector-coverage', { seed: false });
      await setupInstalledConsent(installers, f, key, 2);
      const { database } = confirmInstalledUpgrade(installers, f, source, legacy);
      const { ownerId: owner, projectId } = json(join(f.root, 'installation.json'));
      const scope = { owner, namespace: 'project\0' + projectId };
      const observer = countingProvider(f);
      const { storage, close } = await openStorage(database);
      const write = work => storage.uow.run(owner, { pauseLock: true }, work);
      const vectorCount = () => scalar(database, 'SELECT count(*) FROM cairn_document_card_vectors');
      const activeCount = () => scalar(database, "SELECT count(*) FROM cairn_document_cards WHERE state = 'active'");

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
          async function lookup(name, args) {
            const reply = await observer.during(name, () => tool(name, args));
            assert.equal(reply.ok, true, name + ' failed with ' + reply.error?.code);
            return reply.value;
          }

          async function stage(label, expectedPosts, lexicalIds, semanticIds = []) {
            await t.test(label, async stage => {
              for (const name of [find, read]) await stage.test(name, async t => {
                const ids = result => result.items.map(({ ref }) => name === find ? ref.cardId : ref.id).sort();
                let offset = observer.posts().length;
                const lexical = await lookup(name, { ...search, semantic: false });
                assert.deepEqual(observer.posts().slice(offset), []);
                assert.deepEqual(ids(lexical), lexicalIds);
                offset = observer.posts().length;
                const result = await lookup(name, search);
                const posts = observer.posts();
                const counters = assertCounters(candidate, f, posts);
                const issued = posts.slice(offset);
                // Context Read exposes the assembled items. A semantic-only card proves hybrid delivery.
                const effective = name === find ? result.trace.effective :
                  ids(result).some(id => !lexicalIds.includes(id)) ? 'hybrid' : 'lexical';
                t.diagnostic(JSON.stringify({ stage: label, tool: name, posts: issued.length,
                  statusSent: counters[name].sent, effective }));
                assert.equal(issued.length, expectedPosts, 'query POST count');
                assert.equal(effective, expectedPosts ? 'hybrid' : 'lexical');
                if (expectedPosts) assert.deepEqual(issued[0], { source: name, url: endpoint, method: 'POST', input: [query] });
                assert.deepEqual(ids(result), [...new Set([...lexicalIds, ...semanticIds])].sort());
                if (!expectedPosts) assert.deepEqual(name === find ? result.items : result, name === find ? lexical.items : lexical);
                if (name === find) {
                  assert.deepEqual(result.items.filter(item => item.channels.semantic).map(({ ref }) => ref.cardId).sort(),
                    semanticIds);
                }
              });
            });
          }

          assert.equal(activeCount(), 0);
          assert.equal(vectorCount(), 0);
          await stage('zero cards', 0, []);

          await putCard('a', 'Opal ledger', 'The opal ledger sits in a blue cabinet.');
          await sweep(1);
          await putCard('b', 'Brass compass', 'The brass compass sits beside the clock.');
          assert.equal(activeCount(), 2);
          assert.equal(vectorCount(), 1);
          await stage('half embedded', 0, ['a']);

          await sweep(2);
          await stage('all embedded', 1, ['a'], ['a', 'b']);

          await putCard('c', 'Green binder', 'The green binder contains the map.');
          assert.equal(activeCount(), 3);
          assert.equal(vectorCount(), 2);
          await stage('new card awaiting sweep', 0, ['a']);
          await sweep(3);
          await stage('new card swept', 1, ['a'], ['a', 'b', 'c']);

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
          await stage('hidden, forgotten and payload-withheld cards', 1, ['a', 'withheld'], ['a', 'b', 'c']);
        }, { key, preload: observer.preload });
      } finally {
        try { assert.equal(JSON.parse(f.run(candidate, ['daemon', 'stop', '--local'])).still_running, 0); }
        finally { await close(); }
      }
    });
  });
