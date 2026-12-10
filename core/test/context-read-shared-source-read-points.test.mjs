import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openMemoryCore } from '../index.mjs';
import { cardLineageRevision, installedContentLayout } from '../content-safety-schema.mjs';
import { lineageFixture } from '../testing/card-lineage-fixture.mjs';
import { safetyFixture } from '../testing/content-safety-s2h-fixture.mjs';
import { host, ns, ok, personal } from '../testing/context-read-core-fixture.mjs';
import { cardHost } from '../testing/raw-source-fixtures.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';

const word = 'zephyrlattice';
const source = {
  client: 'synthetic', sessionId: 'shared-source-read-points-session', eventId: 'shared-source-read-points-message',
  role: 'user', excerpt: `Synthetic log records ${word} in the observatory.`,
  occurredAt: '2003-04-05T06:07:08.000Z',
};
const survivorText = 'Synthetic surviving observatory interpretation.';
const cardTitle = 'Synthetic observatory Card';
const cardBody = `Synthetic Card quotes ${word} from the log.`;
const qualification = {
  version: 1, slot: { subject: 'observatory', property: 'interpretation', scope: null, applies: null },
  value: 'surviving', attribution: 'direct', commitment: 'adopted',
  anchors: [{ receiptIndex: 0, start: 0, end: source.excerpt.length, text: source.excerpt,
    fields: ['subject', 'property', 'value', 'attribution', 'commitment'] }],
};
const itemId = ({ ref }) => ref.memoryId ?? ref.cardId;
const decodeSnapshot = snapshot => JSON.parse(Buffer.from(snapshot.split('.')[0], 'base64url').toString());

function assertWithheld(forbidden, ...responses) {
  for (const response of responses) {
    const snapshot = response.value?.snapshot;
    const wire = JSON.stringify([response, snapshot == null ? null : decodeSnapshot(snapshot)]);
    for (const [label, value] of Object.entries(forbidden)) {
      assert.equal(wire.includes(value), false, `withheld ${label}: ${value}`);
    }
  }
}

async function fixture(t, physical, { qualified = false } = {}) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('synthetic fixture must remain offline'));
  const trusted = host();
  const options = { contextRead: { version: 'context-read-v1', authority: trusted.authority,
    counter: { id: 'synthetic', countTokens: () => 1 } } };
  let core, db, callCard;
  if (physical === 53) {
    const f = await lineageFixture(t, { base: 33, eventTime: true, options });
    ({ core, db, call: callCard } = f);
  } else {
    const f = physical === 48 ? safetyFixture(t, 33) : { workspace: createTestWorkspace(t) };
    if (physical === 48) assert.equal((await f.migrate()).physical, physical);
    const path = f.path ?? join(f.workspace.path, 'store.sqlite');
    const author = cardHost();
    core = openMemoryCore({ path, ...options, ...(physical === 29 ? { raw: true } : {}), privateCards: author.options });
    f.workspace.defer(() => core.close());
    db = new DatabaseSync(path, { readOnly: true });
    f.workspace.defer(() => db.close());
    callCard = (method, input) => author.call(core, method, { namespace: ns, ...input });
  }
  const layout = installedContentLayout(db);
  assert.equal(layout.physical, physical);
  assert.equal(layout.suppressionRevision, physical === 29 ? 0 : 1);
  assert.equal(cardLineageRevision(layout), physical === 53 ? 1 : 0);

  function admit(content, namespace = ns, receipt = source, claim) {
    const memory = ok(core.admit({ namespace, memory: { content, kind: 'fact' }, receipts: [receipt],
      ...(claim && { qualification: claim }) })).memory;
    return { type: 'memory', namespace, memoryId: memory.id, revision: memory.revision };
  }
  const retired = admit('Synthetic retired sextant interpretation.');
  const survivor = admit(survivorText, ns, source, qualified ? qualification : undefined);
  const receipts = db.prepare('SELECT id, receipt_key FROM receipts WHERE memory_id=?');
  const retiredReceipts = receipts.all(retired.memoryId);
  const survivingReceipts = receipts.all(survivor.memoryId);
  assert.equal(retiredReceipts.length, 1);
  assert.equal(survivingReceipts.length, 1);
  const [retiredReceipt] = retiredReceipts;
  const [survivingReceipt] = survivingReceipts;
  assert.equal(retiredReceipt.receipt_key, survivingReceipt.receipt_key);
  assert.notEqual(retiredReceipt.id, survivingReceipt.id);
  const forbidden = { 'source word': word, 'retired receipt id': retiredReceipt.id,
    'surviving receipt id': survivingReceipt.id, 'session id': source.sessionId, 'event id': source.eventId };

  const get = ({ namespace, memoryId }) => core.get({ namespace, memoryId });
  for (const [ref, receiptId] of [[retired, retiredReceipt.id], [survivor, survivingReceipt.id]]) {
    const [receipt] = ok(get(ref)).receipts;
    assert.equal(receipt.id, receiptId);
    assert.equal(receipt.excerpt, source.excerpt);
    assert.equal(receipt.sessionId, source.sessionId);
    assert.equal(receipt.eventId, source.eventId);
  }

  const call = (method, input) => trusted.call(core, method, input);
  const fetch = (refs, patch = {}) => call('fetchCandidateEvidence', { readSet: [ns], intent: 'current', refs, ...patch });
  const replay = (response, readSet = [ns]) => {
    const { snapshot } = ok(response);
    assert.equal(typeof snapshot, 'string');
    return call('fetchCandidateEvidence', { readSet, snapshot });
  };
  async function refresh(projection) {
    const result = await call('refreshContextIndex', { ...projection, budget: { maxItems: 1024, maxMs: 5000 } });
    assert.equal(ok(result).status, 'complete');
  }
  const read = (projection, patch = {}) => call('contextRead', {
    ...projection, query: 'observatory', raw: false, semantic: false, deadlineMs: 5000, ...patch,
  });
  function forget() {
    const { namespace, memoryId, revision } = retired;
    assert.equal(ok(core.forget({ namespace, memoryId, expectedRevision: revision })).forgotten, true);
    assert.deepEqual(receipts.all(survivor.memoryId).map(row => row.id), [survivingReceipt.id]);
  }
  function card() {
    const draft = ok(callCard('createCardDraft', { actionId: 'shared-source-draft', drafting: 'authored', input: {
      title: cardTitle, body: cardBody, memoryRefs: [survivor], sourcePolicy: 'retained-receipts-v1',
    } }));
    const { id, revision, bodyRevision } = ok(callCard('confirmCardDraft', { actionId: 'shared-source-confirm',
      cardId: draft.id, expectedRevision: draft.revision, applicability: 'current' }));
    return { type: 'card', namespace: ns, cardId: id, revision, bodyRevision };
  }
  return { admit, survivor, forbidden, receiptId: survivingReceipt.id, fetch, replay, refresh, read, forget, card };
}

function assertVisibleReceipt(item, receiptId) {
  assert.deepEqual(item.provenance.sources.map(source => source.receiptId), [receiptId]);
  assert.deepEqual(item.provenance.receiptMetadata.map(source => source.receiptId), [receiptId]);
}

function assertSurvivor(f, response) {
  const value = ok(response);
  assert.deepEqual(value.items.map(itemId), [f.survivor.memoryId]);
  assert.equal(value.items[0].content, survivorText);
  assert.deepEqual(value.items[0].provenance.sources, []);
  assert.deepEqual(value.items[0].provenance.receiptMetadata, []);
}

test('fetch withholds qualification anchors and their receipt id', async t => {
  const f = await fixture(t, 29, { qualified: true });
  const before = f.fetch([f.survivor]);
  const [item] = ok(before).items;
  assert.deepEqual(item.qualification.anchors.map(anchor => anchor.receiptId), [f.receiptId]);
  assertVisibleReceipt(item, f.receiptId);
  assert.deepEqual(ok(f.replay(before)), ok(before));

  f.forget();
  const after = f.fetch([f.survivor]);
  assert.equal(ok(after).items[0].qualification, null, 'withheld qualification anchors');
  const replay = f.replay(after);
  assertWithheld(f.forbidden, after, replay);
  assertSurvivor(f, after);
  assert.deepEqual(ok(replay), ok(after));
});

for (const physical of [29, 48]) {
  for (const marked of [false, true]) {
    test(`physical ${physical}: legacy fence with a${marked ? ' marked' : 'n unmarked'} namespace`, async t => {
      const f = await fixture(t, physical);
      const before = f.fetch([f.survivor]);
      assertVisibleReceipt(ok(before).items[0], f.receiptId);
      const beforeSnapshot = decodeSnapshot(ok(before).snapshot);
      assert.deepEqual(beforeSnapshot.refs, [[0, 'memory', f.survivor.memoryId, f.survivor.revision]]);
      assert.equal(beforeSnapshot.generations.length, 1);
      assert.deepEqual(ok(f.replay(before)), ok(before));

      if (marked) f.forget();
      const after = f.fetch([f.survivor]);
      if (marked) {
        const replay = f.replay(after);
        assertWithheld(f.forbidden, after, replay);
        assertSurvivor(f, after);
        assert.deepEqual(ok(replay), ok(after));
        const afterSnapshot = decodeSnapshot(ok(after).snapshot);
        assert.deepEqual(afterSnapshot.refs, beforeSnapshot.refs);
        assert.ok(afterSnapshot.generations[0].memory > beforeSnapshot.generations[0].memory);
        assert.notDeepEqual(afterSnapshot.fences, beforeSnapshot.fences);
      } else {
        assert.equal(JSON.stringify(after), JSON.stringify(before));
        assert.deepEqual(ok(f.replay(after)), ok(before));
      }
    });
  }
}

test('one read set withholds only the marked namespace evidence', async t => {
  const f = await fixture(t, 48);
  const independent = { ...source, sessionId: 'other-session', eventId: 'other-message',
    excerpt: 'Synthetic independent observatory source.' };
  const other = f.admit('Synthetic personal observatory record.', personal, independent);
  const readSet = [ns, personal];
  const before = f.fetch([f.survivor, other], { readSet });
  const [markedBefore, unmarkedBefore] = ok(before).items;
  assert.deepEqual(ok(before).items.map(itemId), [f.survivor.memoryId, other.memoryId]);
  assertVisibleReceipt(markedBefore, f.receiptId);
  assert.equal(unmarkedBefore.provenance.sources.length, 1);

  f.forget();
  const after = f.fetch([f.survivor, other], { readSet });
  const replay = f.replay(after, readSet);
  assertWithheld(f.forbidden, after, replay);
  const [marked, unmarked] = ok(after).items;
  assert.deepEqual(ok(after).items.map(itemId), [f.survivor.memoryId, other.memoryId]);
  assert.deepEqual(marked.provenance.sources, []);
  assert.deepEqual(marked.provenance.receiptMetadata, []);
  assert.deepEqual(unmarked, unmarkedBefore);
  assert.deepEqual(ok(replay), ok(after));
  const beforeSnapshot = decodeSnapshot(ok(before).snapshot);
  const afterSnapshot = decodeSnapshot(ok(after).snapshot);
  assert.deepEqual(afterSnapshot.refs, beforeSnapshot.refs);
  const [markedIndex, unmarkedIndex] = afterSnapshot.refs.map(ref => ref[0]);
  assert.ok(afterSnapshot.generations[markedIndex].memory > beforeSnapshot.generations[markedIndex].memory);
  assert.deepEqual(afterSnapshot.generations[unmarkedIndex], beforeSnapshot.generations[unmarkedIndex]);
  assert.equal(afterSnapshot.fences[1], beforeSnapshot.fences[1]);
});

test('physical 53 Card lineage withholds the Card and shared evidence', async t => {
  const f = await fixture(t, 53);
  const card = f.card();
  const refs = [card, f.survivor];
  const projection = { readSet: [ns], types: ['memory', 'card'], intent: 'current' };
  await f.refresh(projection);
  const beforeRead = ok(await f.read(projection));
  assert.equal(beforeRead.metered.items.find(item => item.ref.id === card.cardId).body, `${cardTitle}\n${cardBody}`);
  assert.ok(decodeSnapshot(beforeRead.snapshot).refs.some(ref => ref[2] === card.cardId));
  const beforeFetch = f.fetch(refs);
  assert.deepEqual(ok(beforeFetch).items.map(itemId), [card.cardId, f.survivor.memoryId]);
  assert.equal(ok(beforeFetch).items[0].body, cardBody);
  assertVisibleReceipt(ok(beforeFetch).items[1], f.receiptId);
  assert.deepEqual(ok(f.replay(beforeFetch)), ok(beforeFetch));

  f.forget();
  const afterRead = await f.read(projection);
  const afterFetch = f.fetch(refs);
  const readReplay = f.replay(afterRead);
  const fetchReplay = f.replay(afterFetch);
  assertWithheld({ 'Card id': card.cardId, 'Card title': cardTitle, ...f.forbidden },
    afterRead, afterFetch, readReplay, fetchReplay);
  assert.deepEqual(ok(afterRead).metered.items.map(item => item.body), [survivorText]);
  assertSurvivor(f, afterFetch);
  assert.deepEqual(ok(readReplay).items, ok(afterFetch).items);
  assert.deepEqual(ok(fetchReplay), ok(afterFetch));
});

for (const representation of ['representation-v2', 'memory-compact-v1']) {
  test(`history Context Read withholds shared evidence in ${representation}`, async t => {
    const f = await fixture(t, 53);
    const projection = { readSet: [ns], types: ['memory'], intent: 'history' };
    const compact = representation === 'memory-compact-v1';
    await f.refresh(projection);
    const before = await f.read(projection, { representation });
    assert.equal(decodeSnapshot(ok(before).snapshot).intent, 'history');
    const [beforeItem] = ok(before).metered.items;
    assert.equal(beforeItem.body, survivorText);
    if (compact) assert.equal(beforeItem.date, '2003-04-05T06:07Z');
    else assert.deepEqual(beforeItem.sources.map(source => source.excerpt), [source.excerpt]);
    assertVisibleReceipt(ok(f.replay(before)).items[0], f.receiptId);

    f.forget();
    const after = await f.read(projection, { representation });
    const value = ok(after);
    assert.equal(decodeSnapshot(value.snapshot).intent, 'history');
    assert.deepEqual(value.diagnostics.items.map(itemId), [f.survivor.memoryId]);
    if (compact) assert.deepEqual(value.metered.items, [{ date: null, body: survivorText }], 'withheld source date');
    const replay = f.replay(after);
    assertWithheld(f.forbidden, after, replay);
    if (!compact) {
      assert.equal(value.metered.items[0].body, survivorText);
      assert.deepEqual(value.metered.items[0].sources, []);
    }
    assertSurvivor(f, replay);
  });
}
