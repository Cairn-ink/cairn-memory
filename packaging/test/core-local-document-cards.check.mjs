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

for (const order of ['date', 'rank']) {
  for (const size of [2, 1]) test(`whole ${order} order redeems ${size} linked cards`, async t => {
    const database = join(createTestWorkspace(t).path, 'ordered.sqlite');
    await seed(database, { titleText: 'New', cards: ['west dome\n' + ' up'.repeat(2150)] });
    const { storage, service, close } = await openStorage(database, undefined,
      { contextReadOrder: order, contextReadDocumentCards: 'whole' });
    t.after(close);
    await storage.uow.run(owner, { pauseLock: true }, async tx => {
      const date = Date.UTC(2026, 11, 3, 2, 10);
      const text = 'The old equipment is in the west dome beside the stairs.';
      const memory = await storage.memories.insert(tx, scope, {
        text, textHash: 'sha256:' + sha256(text), kind: 'fact', origin: 'explicit', confidence: 1,
        embedding: null, source: { kind: 'mcp', client: null, sessionId: null },
      }, [{ client: 'fixture', sessionId: 'old', messageId: 'entry', role: 'user', excerpt: text, occurredAtMs: date }], date);
      if (size === 1) return;
      const body = 'west dome\n' + ' on'.repeat(2150);
      await storage.documentCards.put(tx, scope, { scope, id: sha256('old'), title: 'Old', body,
        contentHash: sha256(body), date, stale: [], sentences: [], origin: 'manual', sourceMessage: null,
        sourceMemories: [{ id: memory.id, revision: memory.revision }] });
    });
    const { assembly } = await service.readContext(set, input);
    assert.match(assembly.items[0].body, order === 'rank' ? /telescope/ : /old equipment/);
    const cards = assembly.items.filter(item => item.ref);
    assert.equal(cards.length, size);
    for (const item of cards) {
      const { title, page } = await service.fetchEvidence(set, { ref: item.ref });
      assert.ok(item.body === title + '\n' + page.text, 'whole body must match redeemed ' + title);
    }
  });
}

test('C3 whole uses verified text even if a later store read would differ', async t => {
  const database = join(createTestWorkspace(t).path, 'privacy.sqlite');
  const { storage, service, close } = await privacyCard(database, 'whole');
  t.after(close);
  const sentinel = 'The unverified shutter is violet.';
  const original = storage.documentCards.get;
  let reads = 0;
  const get = t.mock.method(storage.documentCards, 'get', async function (...args) {
    const card = await original.apply(this, args);
    // Qualification and final delivery both verify the card.
    return ++reads <= 2 ? card : { ...card, body: card.body + '\n' + sentinel };
  });
  const { assembly } = await service.readContext(set, input);
  assert.ok(!JSON.stringify(assembly).includes(sentinel), 'unverified store sentence reached the pack');
  assert.ok(assembly.items[1].body === full);
  assert.equal(get.mock.callCount(), 2, 'only qualification and delivery may load the card');
});

const authoredSentences = ['West dome observations.', 'The brass dial points north.', sentence];
const observation = 'The wind rose' + ' up'.repeat(1500) + '.';
const authoredBody = authoredSentences.join(' ' + observation + ' ');

async function authoredCard(t, mode) {
  const database = join(createTestWorkspace(t).path, 'authored.sqlite');
  await seed(database, { cards: [authoredBody] });
  const { storage, service, close } = await openStorage(database, undefined, { contextReadDocumentCards: mode });
  t.after(close);
  const id = sha256('0');
  const read = () => service.readContext(set, input);
  const find = () => service.findCandidates(set, search);
  const fetch = args => service.fetchEvidence(set, args);
  async function saveAndForget(text, writer = service) {
    const source = { kind: 'mcp', client: null, sessionId: null };
    const saved = await writer.save(scope, text, source);
    assert.equal(saved.status, 'saved');
    assert.ok(saved.item.text === text);
    assert.equal((await writer.forget(scope, saved.item.id, source)).status, 'forgotten');
  }
  async function visibleCard(pack) {
    const [memory, card] = pack.assembly.items;
    assert.equal(memory.body, 'The telescope is in the west dome.');
    assert.ok(card?.ref);
    if (mode === 'whole') assert.ok(card.body === 'Observing log\n' + authoredBody);
    else assert.equal(card.excerpt, 'Card excerpt.');
    assert.ok((await find()).items.some(row => row.ref.id === id));
    const pages = [];
    let text = '', cursor;
    do {
      const args = { ref: card.ref, ...(cursor && { cursor }) };
      pages.push(args);
      const { page } = await fetch(args);
      text += page.text;
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(pages.length > 1 && text === authoredBody);
    return { pages, text };
  }
  return { storage, id, read, find, fetch, saveAndForget, visibleCard };
}

for (const mode of ['excerpt', 'whole']) {
  // Same owner, origin manual, sourceMessage null, no sentence bindings, parent visible.
  // This records current behaviour while the same-text policy is pending.
  // Expect this cell to flip when that policy lands.
  test('C-a ' + mode + ' forget a separate sentence memory', async t => {
    const { read, saveAndForget, visibleCard } = await authoredCard(t, mode);
    await saveAndForget(sentence);
    const pack = await read();
    const { text } = await visibleCard(pack);
    assert.equal(JSON.stringify(pack).includes(sentence), mode === 'whole');
    assert.ok(text.includes(sentence));
  });

  test('C-b ' + mode + ' forget the full authored body', async t => {
    const { storage, id, read, find, fetch, saveAndForget, visibleCard } = await authoredCard(t, mode);
    const before = await read();
    const { pages } = await visibleCard(before);
    // SQLite also purges matching cards on erase. Replay the service's forget fact
    // against the live card so read-time visibility has to block it independently.
    const writer = await openStorage(join(createTestWorkspace(t).path, 'writer.sqlite'));
    t.after(writer.close);
    const write = t.mock.method(writer.storage.suppressions, 'writeFact');
    await saveAndForget(authoredBody, writer.service);
    const fact = write.mock.calls.map(call => call.arguments[1])
      .find(row => row.origin === 'forget' && row.kind === 'text');
    assert.ok(fact);
    await seedFact(storage, fact);
    const after = await read();
    assert.deepEqual(after.assembly.items, before.assembly.items.slice(0, 1));
    for (const result of [after, await find()]) {
      const wire = JSON.stringify(result);
      for (const marker of [id, observation, ...authoredSentences]) assert.ok(!wire.includes(marker));
    }
    for (const args of pages) await assert.rejects(fetch(args), { code: 'evidence_unavailable' });
  });

  test('C-b2 ' + mode + ' core suppresses the forgotten authored body', async t => {
    const { storage, id, read, find, fetch, saveAndForget, visibleCard } = await authoredCard(t, mode);
    const before = await read();
    const { pages } = await visibleCard(before);
    const card = await storage.uow.run(owner, { readOnly: true }, tx => storage.documentCards.get(tx, scope, id));
    assert.equal(card?.id, id);
    const writer = await openStorage(join(createTestWorkspace(t).path, 'writer.sqlite'));
    t.after(writer.close);
    const write = t.mock.method(writer.storage.suppressions, 'writeFact');
    await saveAndForget(authoredBody, writer.service);
    const fact = write.mock.calls.map(call => call.arguments[1])
      .find(row => row.origin === 'forget' && row.kind === 'text');
    assert.ok(fact);
    await seedFact(storage, fact);

    // Bypass SQLite's get filter for this card alone to isolate core's
    // authoredTextVisibility verdict with live visibilityInputs and forget fact.
    const original = storage.documentCards.get;
    t.mock.method(storage.documentCards, 'get', async function (...args) {
      const [, callerScope, cardId] = args;
      if (cardId === id && callerScope.owner === owner && callerScope.namespace === scope.namespace) return card;
      return original.apply(this, args);
    });
    const after = await read();
    for (const [label, result] of [['pack', after], ['find', await find()]]) {
      const wire = JSON.stringify(result);
      assert.ok(!wire.includes(id), 'forgotten card id reached ' + label);
      for (const marker of [observation, ...authoredSentences]) assert.ok(!wire.includes(marker));
    }
    assert.deepEqual(after.assembly.items, before.assembly.items.slice(0, 1));
    for (const args of pages) await assert.rejects(fetch(args), { code: 'evidence_unavailable' });
  });
}
