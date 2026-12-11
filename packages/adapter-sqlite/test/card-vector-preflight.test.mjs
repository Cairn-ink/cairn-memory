import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { coreDigest } from '@cairn-ink/core';
import { DOCUMENT_CARD_SEARCH_TEXT_VERSION } from '@cairn-ink/core/routing';
import { createSqliteAdapter } from '../src/adapter.mjs';
import { openStorage } from '../src/schema/open.mjs';
import { scopeKey } from '../src/storage-values.mjs';
import { scratch, seedFact } from './storage-fixtures.mjs';

const scope = { owner: 'test-owner', namespace: 'test-project' };
const target = { model: 'test-embedding', dimensions: 2 };
const body = 'A synthetic headland stands above the ocean.';
const capabilities = { documentCards: true, contextRead: true };
const readSet = ({ owner, namespace }) => ({ owner, namespaces: [namespace], accessGenerations: [0] });
const vector = Buffer.from('0000803f00000000', 'hex');

async function fixture(t, { v9 = false } = {}) {
  const { path, remove } = scratch();
  if (v9) {
    const initial = await openStorage(path);
    await initial.close();
    const raw = new DatabaseSync(path);
    try { raw.exec('DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance; DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9'); }
    finally { raw.close(); }
  }
  let now = 0;
  const db = await openStorage(path);
  const storage = createSqliteAdapter(db, { capabilities, monotonicMs: () => now });
  t.after(async () => {
    try { await storage.close(); }
    finally { remove(); }
  });
  const record = { id: 'test-card', scope, origin: 'manual', title: 'Headland', body,
    contentHash: 'test-hash', date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  await storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.documentCards.put(tx, scope, record));
  const edit = work => storage.uow.run(scope.owner, {}, tx => db.port(tx, scope.owner, { write: true }, work));
  const insert = (overrides = {}) => edit(connection => {
    const row = { model: target.model, version: DOCUMENT_CARD_SEARCH_TEXT_VERSION,
      hash: record.contentHash, dimensions: target.dimensions, vector, ...overrides };
    connection.exec('PRAGMA ignore_check_constraints = ON');
    try {
      connection.prepare('INSERT INTO cairn_document_card_vectors VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(...scopeKey(scope), record.id, row.model, row.version, row.hash, row.dimensions, row.vector);
    } finally { connection.exec('PRAGMA ignore_check_constraints = OFF'); }
  });
  const probe = (forScope = scope, options = {}, readOnly = true) => storage.uow.run(forScope.owner, { readOnly }, tx =>
    storage.contextRead.cardVectorsStored(tx, readSet(forScope), { target, deadlineAtMs: 10, ...options }));
  return { storage, edit, insert, probe, setTime: value => { now = value; } };
}

for (const [label, overrides] of [
  ['wrong model', { model: 'other-model' }],
  ['wrong dimensions', { dimensions: 1, vector: vector.subarray(0, 4) }],
  ['old search text', { version: DOCUMENT_CARD_SEARCH_TEXT_VERSION - 1 }],
  ['stale content hash', { hash: 'stale-hash' }],
  ['corrupt vector', { vector: Buffer.from('0000c07f00000000', 'hex') }],
  ['zero norm', { vector: Buffer.alloc(8) }],
  ['malformed vector', { vector: Buffer.alloc(3) }],
]) {
  test('qualified preflight rejects ' + label, async t => {
    const { insert, probe } = await fixture(t);
    await insert(overrides);
    assert.equal(await probe(), false);
  });
}

test('qualified preflight accepts the exact target only in a live read transaction and matching scope', async t => {
  const { insert, probe, setTime } = await fixture(t);
  assert.equal(await probe(), false);
  await insert();
  assert.equal(await probe(), true);
  assert.equal(await probe({ ...scope, namespace: 'foreign' }), false);
  assert.equal(await probe({ ...scope, owner: 'foreign' }), false);
  assert.equal(await probe(scope, {}, false), false);
  assert.equal(await probe(scope, { signal: AbortSignal.abort() }), false);
  setTime(10);
  assert.equal(await probe(), false);
});

test('qualified preflight rejects a hidden card even with a matching stored vector', async t => {
  const { insert, edit, probe } = await fixture(t);
  await insert();
  await edit(db => db.prepare("UPDATE cairn_document_cards SET state = 'hidden', hidden_reason = 'hidden'").run());
  assert.equal(await probe(), false);
});

test('qualified preflight rejects a deliberately reintroduced vector for withheld payload', async t => {
  const { insert, probe, storage } = await fixture(t);
  await seedFact(storage, { ...scope, kind: 'text', mode: 'exact', origin: 'forget', actionId: 'forget-payload',
    text: { digests: [await coreDigest('Headland\n\n' + body)] } });
  const lexical = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
    storage.documentCards.get(tx, scope, 'test-card'));
  assert.ok(lexical, 'the exact embedding payload withhold still allows lexical card visibility');
  await insert();
  assert.equal(await probe(scope, { target: undefined }), true);
  assert.equal(await probe(), false);
});

test('v9 has no qualified preflight or write capability for local v2', async t => {
  const { probe, storage } = await fixture(t, { v9: true });
  assert.equal(await probe(), false);
  assert.equal(storage.contextRead.cardVector, undefined);
  assert.equal(storage.documentCards.putEmbedding, undefined);
});
