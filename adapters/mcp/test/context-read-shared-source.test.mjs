import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { openMemoryCore } from '../../../core/index.mjs';
import { cardHost } from '../../../core/testing/raw-source-fixtures.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { daemonVector } from '../local-daemon-identity.mjs';
import { createLocalSharedRuntime } from '../local-shared-runtime.mjs';
import { connect, ns, ok } from './local-shared-support.mjs';

const word = 'zephyrlattice';
const source = { client: 'synthetic', sessionId: 'shared-session', eventId: 'shared-message',
  role: 'user', excerpt: 'Synthetic observatory log records zephyrlattice in the margin.',
  occurredAt: '2003-04-05T06:07:08.000Z' };
const bText = 'Synthetic surviving observatory interpretation.';
const title = 'Synthetic observatory Card';
const body = 'Synthetic observatory Card quotes zephyrlattice.';
const snapshotKey = 'ink.cairn/context-read-snapshot';
const read = 'read_memory_context';
const fetch = 'fetch_memory_candidate_evidence';
const itemId = ({ ref }) => ref.id ?? ref.memoryId ?? ref.cardId;
const memoryRef = ({ id, revision }) => ({ type: 'memory', namespace: ns, memoryId: id, revision });

function seed(path) {
  const author = cardHost();
  const core = openMemoryCore({ path, raw: true, privateCards: author.options });
  try {
    const admit = content => ok(core.admit({ namespace: ns, memory: { content, kind: 'fact' }, receipts: [source] })).memory;
    const a = admit('Synthetic retired sextant interpretation.');
    const b = admit(bText);
    const card = (method, input) => ok(author.call(core, method, { namespace: ns, ...input }));
    const draft = card('createCardDraft', { actionId: 'shared-draft', drafting: 'authored',
      input: { title, body, memoryRefs: [memoryRef(b)], sourcePolicy: 'retained-receipts-v1' } });
    const { id, revision, bodyRevision } = card('confirmCardDraft', { actionId: 'shared-confirm',
      cardId: draft.id, expectedRevision: draft.revision, applicability: 'current' });
    return { a, b, cardRef: { type: 'card', namespace: ns, cardId: id, revision, bodyRevision } };
  } finally { core.close(); }
}

function receiptIds(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 29);
    const rows = db.prepare('SELECT id, memory_id FROM receipts WHERE event_id=? AND excerpt=?')
      .all(source.eventId, source.excerpt);
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0].id, rows[1].id);
    return new Map(rows.map(row => [row.memory_id, row.id]));
  } finally { db.close(); }
}

function assertWithheld(response, forbidden) {
  const decoded = [response.envelope, response.meta];
  for (const snapshot of [response.envelope.value?.snapshot, response.meta?.[snapshotKey]]) {
    // Some hosts retain signed snapshots behind opaque connection-local handles.
    if (snapshot?.includes('.')) decoded.push(JSON.parse(Buffer.from(snapshot.split('.')[0], 'base64url').toString()));
  }
  const wire = JSON.stringify(decoded);
  for (const value of forbidden) assert.equal(wire.includes(value), false, `withheld source data: ${value}`);
}

test('layout-29 managed Context Read withholds a forgotten shared source', { timeout: 30000 }, async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('synthetic fixture must remain offline'));
  const workspace = createTestWorkspace(t), path = join(workspace.path, 'shared-source.sqlite');
  const { a, b, cardRef } = seed(path);
  const ids = receiptIds(path);
  const { eligible, configuration } = daemonVector(['--db', path, '--owner', ns.ownerId]);
  assert.equal(eligible, true);
  assert.deepEqual(configuration, { path, namespace: ns, raw: true, rawSearch: true, contextRead: 'context-read-v1' });
  const host = createLocalSharedRuntime(configuration, { manageRawUpkeep: true });
  workspace.defer(() => host.close());
  const { client } = await connect(t, host);
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    const text = response.content[0].text, envelope = JSON.parse(text);
    return { text, meta: response._meta, envelope, value: ok(envelope) };
  };
  const representations = [undefined, 'representation-v2', 'representation-v2-dated'];
  const reads = [['memory'], ['memory', 'card']].flatMap(types => representations.map(representation => ({
    query: 'observatory', intent: 'current', semantic: false, deadlineMs: 5000, types,
    ...(representation && { representation }),
  })));
  const refs = [cardRef, memoryRef(b)];
  const forbidden = [word, ...ids.values(), source.sessionId, source.eventId, cardRef.cardId];

  // The unforgotten control checks the serialized tool text, including item
  // order and copied fences, as well as the exact full evidence on replay.
  for (const args of reads) {
    const first = await call(read, args);
    const expected = args.types.includes('card') ? [cardRef.cardId, b.id] : [b.id];
    assert.deepEqual(first.value.items.map(itemId).sort(), expected.sort());
    assert.equal(first.value.items.find(item => itemId(item) === b.id).sources[0].excerpt, source.excerpt);
    if (args.types.includes('card')) assert.equal(first.value.items.find(item => itemId(item) === cardRef.cardId).body, title + '\n' + body);
    assert.equal((await call(read, args)).text, first.text);
  }
  for (const intent of ['current', 'history']) {
    const first = (await call(fetch, { refs, intent })).value;
    assert.deepEqual(first.items.map(itemId), [cardRef.cardId, b.id]);
    assert.equal(first.items[0].body, body);
    assert.equal(first.items[1].provenance.sources[0].receiptId, ids.get(b.id));
    assert.equal(JSON.stringify((await call(fetch, { snapshot: first.snapshot })).value.items), JSON.stringify(first.items));
  }

  assert.equal((await call('forget_memory', { memoryId: a.id, expectedRevision: a.revision })).value.forgotten, true);
  const inspected = await call('inspect_memory', { memoryId: b.id });
  assert.deepEqual(inspected.value.receipts, []);
  assertWithheld(inspected, forbidden);

  function assertEvidence(result, expected) {
    assert.deepEqual(result.value.items.map(itemId), expected);
    for (const item of result.value.items) {
      assert.equal(item.content, bText);
      assert.deepEqual(item.provenance.sources, []);
      assert.deepEqual(item.provenance.receiptMetadata, []);
    }
    assertWithheld(result, forbidden);
  }

  for (const args of reads) await t.test(`withholds during ${args.types.join('/')} read (${args.representation ?? 'default'})`, async () => {
    const result = await call(read, args);
    assert.deepEqual(result.value.items.map(itemId), [b.id]);
    assert.equal(result.value.items[0].body, bText);
    assert.deepEqual(result.value.items[0].sources, []);
    assertWithheld(result, forbidden);
    assertEvidence(await call(fetch, { refs: [result.value.items[0].ref], intent: args.intent }), [b.id]);
    assert.equal(typeof result.meta[snapshotKey], 'string');
    assertEvidence(await call(fetch, { snapshot: result.meta[snapshotKey] }), [b.id]);
  });
  for (const intent of ['current', 'history']) {
    for (const [kind, selected, expected] of [['mixed', refs, [b.id]], ['memory', [refs[1]], [b.id]], ['card', [cardRef], []]]) {
      await t.test(`withholds during ${kind} fetch and snapshot replay (${intent})`, async () => {
        const result = await call(fetch, { refs: selected, intent });
        assertEvidence(result, expected);
        assert.equal(typeof result.value.snapshot, 'string');
        const replay = await call(fetch, { snapshot: result.value.snapshot });
        assertEvidence(replay, expected);
        assert.equal(JSON.stringify(replay.value.items), JSON.stringify(result.value.items));
      });
    }
  }
});
