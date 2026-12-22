import assert from 'node:assert/strict';
import { seedFact, sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { hostedV1Digest } from '../../packages/core/src/privacy/fingerprint.mjs';
import { buildDocumentCard } from '../../packages/core/src/routing/card.mjs';
import { openLocalService } from '../core-local/host.mjs';
import { localClock } from '../core-local/local-provider.mjs';
import { join } from 'node:path';
import test from 'node:test';
import { daemonVector } from '../../adapters/mcp/local-daemon-identity.mjs';
import { activeStore, seed } from '../../tools/testing/local-linked-card-fetch.qualification.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { installCandidate, withStdio } from './fixtures/local-host-wire-replay.mjs';

const owner = 'synthetic-owner';
const search = { query: 'west dome', types: ['memory', 'card'], intent: 'current', semantic: false, deadlineMs: 5000 };
const sentence = 'The amber shutter closes at midnight.';
const body = 'West dome observations.\n' + ' up'.repeat(5900) + '\n' + sentence;
const full = 'Observing log\n' + body;
const prepare = database => seed(database, { sessionCards: true, cards: [body] });
const args = database => ['--db', database, '--owner', owner];
const whole = database => [...args(database), "--context-read-document-cards", "whole"];
const excerpt = database => [...args(database), '--context-read-document-cards', 'excerpt'];
async function delivered(bin, argv, directory) {
  return withStdio(bin, argv, directory, async request => {
    const { result, error } = await request('tools/call', { name: 'read_memory_context', arguments: search });
    assert.equal(error, undefined);
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text).value.items[1];
  });
}

test('stdio defaults to whole and accepts an excerpt override', async t => {
  const { path } = createTestWorkspace(t);
  const output = join(path, 'out');
  const built = buildCoreLocalCandidate(output);
  const { bin } = installCandidate(join(path, 'direct'), join(output, built.archive.filename), built.package.name);
  const database = join(path, 'store.sqlite');
  await prepare(database);
  const item = await delivered(bin, args(database), path);
  assert.equal(item.excerpt, undefined);
  assert.ok(item.body === full);
  const short = await delivered(bin, excerpt(database), path);
  assert.equal(short.excerpt, 'Card excerpt.');
  assert.ok(!JSON.stringify(short).includes(sentence));
});

test('only excerpt adds a document mode to daemon identity', t => {
  const database = join(createTestWorkspace(t).path, 'store.sqlite');
  const options = { allowLinkedCards: true, allowContextReadOrder: true };
  const vector = argv => daemonVector(argv, { ...options, allowContextReadDocumentCards: true });
  assert.equal(vector(args(database)).eligible, true);
  assert.deepEqual(vector(args(database)), daemonVector(args(database), options));
  assert.deepEqual(vector(whole(database)), vector(args(database)));
  assert.notDeepEqual(vector(excerpt(database)), vector(args(database)));
  assert.equal(vector(excerpt(database)).configuration.contextReadDocumentCards, 'excerpt');
});

test('default and whole share one managed worker', { skip: process.platform !== 'linux' }, async t => {
  const workspace = createTestWorkspace(t);
  const output = join(workspace.path, 'out');
  const built = buildCoreLocalCandidate(output);
  const { database, bin, descriptors } = await activeStore(workspace, built, output, prepare);
  const read = argv => delivered(bin, argv, workspace.path);
  assert.ok((await read(args(database))).body === full);
  const [first] = await descriptors();
  const item = await read(whole(database));
  assert.equal(item.excerpt, undefined);
  assert.ok(item.body === full);
  assert.deepEqual((await descriptors()).map(d => d.incarnation), [first.incarnation]);
  assert.equal((await read(excerpt(database))).excerpt, 'Card excerpt.');
  const workers = await descriptors();
  assert.deepEqual(workers.map(d => d.identity.configuration.contextReadDocumentCards ?? 'whole').sort(), ['excerpt', 'whole']);
  assert.equal(new Set(workers.map(d => d.owner.pid)).size, 2);
});

const scope = { owner, namespace: 'personal\0' };
const set = { owner, namespaces: [scope.namespace], accessGenerations: [1] };
const input = { ...search, representation: 'context-compact-v2', includeCardFetchRefs: true, raw: false };

for (const action of ['forget source message', 'hide card']) {
  test('default local read revokes the whole card after ' + action, async t => {
    const database = join(createTestWorkspace(t).path, 'privacy.sqlite');
    const { session } = await prepare(database);
    const { storage, service, close } = await openLocalService({ database });
    t.after(close);
    const read = () => service.readContext(set, input);
    const before = await read();
    const card = before.assembly.items[1];
    assert.ok(card.body === full);
    assert.ok(card.ref);
    await service.fetchEvidence(set, { ref: card.ref });
    if (action === 'forget source message') {
      await seedFact(storage, { ...scope, actionId: sha256(body), origin: 'forget', kind: 'text', mode: 'exact',
        text: { digests: [await hostedV1Digest(body)] } });
    } else {
      const message = { id: '0', role: 'user', content: body, occurredAtMs: Date.UTC(2026, 11, 3, 2, 30) };
      const { card: { id } } = await buildDocumentCard(message, { scope, client: session.client,
        canonicalSessionKey: storage.hashSessionKey(scope, session.client, session.sessionId) });
      await storage.uow.run(owner, { pauseLock: true }, tx => storage.documentCards.hide(tx, scope, id, 'forget'));
    }
    const after = await read();
    assert.deepEqual(after.assembly.items, before.assembly.items.slice(0, 1));
    assert.ok(!JSON.stringify(after).includes(sentence));
    await assert.rejects(service.fetchEvidence(set, { ref: card.ref }), { code: 'evidence_unavailable' });
  });
}

test('without cards the local host returns identical pack bytes in all modes', async t => {
  const database = join(createTestWorkspace(t).path, 'empty.sqlite');
  await seed(database, { cards: [] });
  t.mock.method(localClock, 'nowMs', () => 100);
  async function pack(options) {
    const runtime = await openLocalService({ database, ...options });
    try {
      const { assembly } = await runtime.service.readContext(set, input);
      assert.equal(assembly.items.length, 1);
      return JSON.stringify(assembly);
    } finally { await runtime.close(); }
  }
  const actual = await pack();
  for (const mode of ['excerpt', 'whole']) assert.equal(await pack({ contextReadDocumentCards: mode }), actual);
});
