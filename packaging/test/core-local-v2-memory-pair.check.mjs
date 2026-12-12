import assert from 'node:assert/strict';
import test from 'node:test';
import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { editFixture } from '../../packages/adapter-sqlite/test/legacy/fixtures.mjs';
import { scratch, sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { createLocalProvider, localClock } from '../core-local/local-provider.mjs';
import { localProviderProfile } from '../core-local/provider-config.mjs';
import { callTool } from '../core-local/wire-tools.mjs';

const scope = { owner: 'owner', namespace: 'personal\0' };
const query = 'petrel';
const tools = ['find_memory_candidates', 'read_memory_context'];
const { embedder: { model, dimensions } } = createLocalProvider({});
const target = { model, dimensions };
const coordinates = [1, ...Array(dimensions - 1).fill(0)];

async function lookup(service, name, types) {
  const reply = await callTool(service, scope, { issue: () => null }, name, { query, types, intent: 'current' });
  const result = JSON.parse(reply.content[0].text);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const diagnostics = reply._meta?.['ink.cairn/context-read-diagnostics'];
  return { candidates: diagnostics?.candidates ?? result.value, items: diagnostics?.items ?? result.value.items };
}

for (const [version, consent] of [[9, 2], [10, 2], [9, 1]]) {
  test(`physical v${version} with consent ${consent}`, async t => {
    const file = scratch();
    let runtime;
    try {
      await (await openSqliteAdapter(file.path)).close();
      // Every case starts from a released layout: 9 has no card vectors; 10 has them but no title provenance.
      editFixture(file.path, db => {
        db.exec('DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance');
        db.exec(version === 9 ? 'DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9' : 'PRAGMA user_version = 10');
      });

      const posts = [], sweepTargets = [], scheduled = [];
      runtime = await openStorage(file.path, undefined, { provider: {
        owner: scope.owner, key: 'synthetic', authorize() {},
        ...(consent === 2 && {
          authorizeV2() {},
          sweep: { scope, callbacks(sweepTarget) {
            sweepTargets.push(sweepTarget);
            return {
              now: localClock.monotonicMs, wallTime: () => 0, jitter: () => 0,
              schedule(_work, delay) { scheduled.push(delay); return () => {}; },
              withState() { assert.fail('scheduled sweep work must not run in this check'); },
            };
          } },
        }),
        async request(url, options) {
          const body = JSON.parse(options.body);
          posts.push(body.input);
          assert.equal(url, localProviderProfile.endpoint + 'embeddings');
          assert.equal(options.method, 'POST');
          assert.equal(body.model, model);
          assert.equal(body.dimensions, dimensions);
          assert.deepEqual(body.input, [query]);
          return Response.json({ object: 'list', model, data: [{ index: 0, embedding: coordinates }] });
        },
      } });
      const { service, storage, sweep } = runtime;
      const cardVectors = version === 10;
      assert.equal(typeof storage.contextRead.cardVector, cardVectors ? 'function' : 'undefined');
      assert.equal(typeof storage.contextRead.cardVectorsStoredForTarget, cardVectors ? 'function' : 'undefined');
      assert.equal(typeof storage.documentCards.putEmbedding, cardVectors ? 'function' : 'undefined');
      assert.equal(Boolean(sweep), cardVectors);
      assert.deepEqual(sweepTargets, cardVectors ? [target] : []);
      sweep?.afterReply();
      assert.deepEqual(scheduled, cardVectors ? [0, 1000] : []);

      if (version === 9 && consent === 2) {
        let cardProbes = 0;
        storage.contextRead.cardVectorsStored = async () => { cardProbes++; return false; };
        t.after(() => assert.equal(cardProbes, 0));
      }
      if (consent === 2) await t.test('empty store', async () => {
        for (const name of tools) {
          const { items } = await lookup(service, name, ['memory', 'card']);
          assert.deepEqual(items, [], name);
          assert.equal(posts.length, 0, name);
        }
      });

      const text = 'A seabird dives for fish.';
      const body = 'An observation from the coast.';
      const card = {
        scope, id: 'notes', title: 'Field notes', body, contentHash: sha256(body), origin: 'manual',
        date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
      };
      await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
        await storage.memories.insert(tx, scope, {
          text, textHash: 'sha256:' + sha256(text.toLowerCase()), kind: 'fact', origin: 'explicit', confidence: 1,
          source: { kind: 'import', client: null, sessionId: null }, embedding: { model, vector: coordinates },
        }, [], 1);
        await storage.documentCards.put(tx, scope, card);
      });

      await t.test('card-only request without a stored card vector', async () => {
        const offset = posts.length;
        for (const name of tools) {
          await lookup(service, name, ['card']);
          assert.equal(posts.length, offset, name);
        }
      });
      if (cardVectors) {
        await storage.uow.run(scope.owner, { pauseLock: true }, tx =>
          storage.documentCards.put(tx, scope, card, { model, vector: Float32Array.from(coordinates) }));
      }

      for (const name of tools) await t.test(name, async () => {
        const offset = posts.length;
        const { candidates, items } = await lookup(service, name, ['memory', 'card']);
        if (consent === 1) {
          assert.equal(candidates.trace.effective, 'lexical');
          assert.deepEqual(posts.slice(offset), []);
          return;
        }
        assert.equal(candidates.channels.semantic.state, 'ready');
        assert.equal(candidates.coverage.byType.memory.embedded, 1);
        assert.equal(candidates.coverage.byType.card.embedded, cardVectors ? 1 : null);
        assert.deepEqual(items.map(({ ref }) => ref.type).sort(), cardVectors ? ['card', 'memory'] : ['memory']);
        assert.deepEqual(posts.slice(offset), [[query]]);
      });
    } finally {
      try { await runtime?.close(); }
      finally { file.remove(); }
    }
  });
}
