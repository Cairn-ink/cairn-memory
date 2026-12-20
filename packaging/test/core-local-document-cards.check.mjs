import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { daemonVector } from '../../adapters/mcp/local-daemon-identity.mjs';
import { seedFact, sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { hostedV1Digest } from '../../packages/core/src/privacy/fingerprint.mjs';
import { buildDocumentCard } from '../../packages/core/src/routing/card.mjs';
import { activeStore, seed } from '../../tools/testing/local-linked-card-fetch.qualification.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { localClock } from '../core-local/local-provider.mjs';
import { installCandidate, withStdio } from './fixtures/local-host-wire-replay.mjs';

const owner = 'synthetic-owner';
const scope = { owner, namespace: 'personal\0' };
const set = { owner, namespaces: [scope.namespace], accessGenerations: [1] };
const search = { query: 'west dome', types: ['memory', 'card'], intent: 'current', semantic: false, deadlineMs: 5000 };
const input = { ...search, representation: 'context-compact-v2', includeCardFetchRefs: true, raw: false };
const sentence = 'The amber shutter closes at midnight.';
const body = 'West dome observations.\n' + ' up'.repeat(5900) + '\n' + sentence;
const full = 'Observing log\n' + body;
const prepare = database => seed(database, { sessionCards: true, cards: [body] });
const args = database => ['--db', database, '--owner', owner];
const whole = database => [...args(database), "--context-read-document-cards", "whole"];
const excerpt = database => [...args(database), '--context-read-document-cards', 'excerpt'];
const open = (database, contextReadDocumentCards) => openStorage(database, undefined,
  { contextReadLinkedCards: 'session', contextReadDocumentCards });

async function delivered(bin, argv, directory) {
  return withStdio(bin, argv, directory, async request => {
    const { result, error } = await request('tools/call', { name: 'read_memory_context', arguments: search });
    assert.equal(error, undefined);
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text).value.items[1];
  });
}

test('B1 explicit excerpt matches the default bytes', async t => {
  const database = join(createTestWorkspace(t).path, 'store.sqlite');
  await prepare(database);
  t.mock.method(localClock, 'nowMs', () => 100);
  async function pack(mode) {
    const runtime = await open(database, mode);
    try {
      const { assembly } = await runtime.service.readContext(set, input);
      assert.equal(assembly.items[1].excerpt, 'Card excerpt.');
      return JSON.stringify(assembly);
    } finally { await runtime.close(); }
  }
  assert.equal(await pack(), await pack('excerpt'));
});

test('B2 documented args deliver the entire document over stdio', async t => {
  const { path } = createTestWorkspace(t);
  const output = join(path, 'out');
  const built = buildCoreLocalCandidate(output);
  const { bin } = installCandidate(join(path, 'direct'), join(output, built.archive.filename), built.package.name);
  const database = join(path, 'store.sqlite');
  await prepare(database);
  const item = await delivered(bin, whole(database), path);
  assert.equal(item.excerpt, undefined);
  assert.ok(item.body === full);
});

test('B3 default and excerpt share one managed worker', { skip: process.platform !== 'linux' }, async t => {
  const workspace = createTestWorkspace(t);
  const output = join(workspace.path, 'out');
  const built = buildCoreLocalCandidate(output);
  const { database, bin, descriptors } = await activeStore(workspace, built, output, prepare);
  const options = { allowLinkedCards: true, allowContextReadOrder: true };
  const vector = argv => daemonVector(argv, { ...options, allowContextReadDocumentCards: true });
  assert.deepEqual(vector(excerpt(database)), daemonVector(args(database), options));
  assert.equal(vector(whole(database)).configuration.contextReadDocumentCards, 'whole');
  const read = argv => delivered(bin, argv, workspace.path);
  assert.equal((await read(args(database))).excerpt, 'Card excerpt.');
  const [first] = await descriptors();
  assert.equal((await read(excerpt(database))).excerpt, 'Card excerpt.');
  assert.deepEqual((await descriptors()).map(d => d.incarnation), [first.incarnation]);
  const item = await read(whole(database));
  assert.equal(item.excerpt, undefined);
  assert.ok(item.body === full);
  const workers = await descriptors();
  assert.deepEqual(workers.map(d => d.identity.configuration.contextReadDocumentCards ?? 'excerpt').sort(), ['excerpt', 'whole']);
  assert.equal(new Set(workers.map(d => d.owner.pid)).size, 2);
});

// The final sentence has independent Raw provenance, beyond the first two pages.
async function privacyCard(database, mode) {
  const { session } = await seed(database, { sessionCards: true, cards: [] });
  const runtime = await open(database, mode);
  const { storage } = runtime;
  const primary = { id: 'log', role: 'user', content: body, occurredAtMs: 100 };
  const secondary = { ...primary, id: 'shutter', content: sentence };
  const { card } = await buildDocumentCard(primary, { scope, client: session.client,
    canonicalSessionKey: storage.hashSessionKey(scope, session.client, session.sessionId) });
  await storage.uow.run(owner, { pauseLock: true }, async tx => {
    for (const message of [primary, secondary]) {
      await storage.raw.archive(tx, { ...session, scope, eventId: message.id, payloadDigest: sha256(message.content) }, [message]);
    }
    const result = await storage.documentCards.put(tx, scope, { id: card.id, scope, origin: 'router',
      title: 'Observing log', body, date: 100, stale: [], contentHash: sha256(body), sourceMemories: [],
      sourceMessage: { ...session, messageId: primary.id }, sentences: [{ start: body.indexOf(sentence), end: body.length,
        source: { ...session, messageId: secondary.id } }] });
    assert.equal(result.status, 'inserted');
  });
  return { ...runtime, id: card.id };
}

async function forget(storage, text) {
  await seedFact(storage, { ...scope, actionId: sha256(text), origin: 'forget', kind: 'text', mode: 'exact',
    text: { digests: [await hostedV1Digest(text)] } });
}

for (const mode of ['excerpt', 'whole']) {
  for (const cell of ['C1', 'C2']) test(cell + ' ' + mode, async t => {
    const database = join(createTestWorkspace(t).path, 'privacy.sqlite');
    const { storage, service, id, close } = await privacyCard(database, mode);
    t.after(close);
    const read = () => service.readContext(set, input);
    const find = () => service.findCandidates(set, search);
    const fetch = args => service.fetchEvidence(set, args);
    if (cell === 'C1') await forget(storage, 'The blue hatch opens at noon.');
    const get = t.mock.method(storage.documentCards, 'get');
    const before = await read();
    const item = before.assembly.items[1];
    assert.ok(item?.ref);
    if (mode === 'whole') assert.ok(item.body === full);
    else assert.equal(item.excerpt, 'Card excerpt.');
    assert.equal(get.mock.callCount(), 2, 'only qualification and delivery may load the card');
    assert.ok((await find()).items.some(row => row.ref.id === id));
    const pages = [];
    let text = '', cursor;
    do {
      const args = { ref: item.ref, ...(cursor && { cursor }) };
      pages.push(args);
      const { page } = await fetch(args);
      text += page.text;
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(pages.length > 1 && text === body);
    if (cell === 'C1') await forget(storage, sentence);
    else await storage.uow.run(owner, { pauseLock: true }, tx => storage.documentCards.hide(tx, scope, id, 'forget'));
    const after = await read();
    assert.deepEqual(after.assembly.items, before.assembly.items.slice(0, 1));
    assert.ok(!JSON.stringify(after).includes(sentence));
    for (const args of pages) await assert.rejects(fetch(args), { code: 'evidence_unavailable' });
    const found = await find();
    assert.ok(found.items.every(row => row.ref.id !== id));
    assert.ok(!JSON.stringify(found).includes(sentence));
  });
}
