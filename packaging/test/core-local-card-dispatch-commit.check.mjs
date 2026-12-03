import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { createLocalProvider, localClock } from '../core-local/local-provider.mjs';

const scope = { owner: 'dispatch-owner', namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const selection = { types: ['memory', 'card'], intent: 'current' };
const { embedder: { model, dimensions } } = createLocalProvider({});

for (const method of ['findCandidates', 'readContext']) {
  test(method + ' qualifies a stored card vector before committing lexical maintenance', async t => {
    let now = 0, credentialRead = false, requests = 0;
    const clock = { ...localClock, monotonicMs: () => now };
    const path = join(createTestWorkspace(t).path, 'dispatch.sqlite');
    const runtime = await openStorage(path, undefined, { provider: {
      owner: scope.owner, clock,
      authorize() {}, authorizeV2() {},
      readKey() { credentialRead = true; return null; },
      request() { requests++; },
      sweep: { scope, callbacks: () => ({}) },
    } });
    t.after(() => runtime.close());
    const { contextRead, documentCards, uow } = runtime.storage;
    const vector = new Float32Array(dimensions);
    vector[0] = 1;
    await uow.run(scope.owner, { pauseLock: true }, tx => documentCards.put(tx, scope, {
      scope, id: 'headland', origin: 'manual', title: 'Headland', body: 'The headland overlooks the ocean.',
      contentHash: 'headland-hash', date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
    }, { model, vector }));

    const probe = contextRead.cardVectorsStoredForTarget;
    let qualified = false;
    contextRead.cardVectorsStoredForTarget = async (...args) => {
      qualified = await probe(...args);
      return qualified;
    };

    // A writer commit can consume the card probe's share of the embedding
    // deadline even though the lexical rebuild finished within its own slice.
    let writer, commits = 0;
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      if (sql === 'BEGIN IMMEDIATE') writer = this;
      if (sql === 'COMMIT' && this === writer) {
        commits++;
        now += 180;
      }
      return exec.call(this, sql);
    });

    await runtime.service[method](readSet, { ...selection, query: 'headland' });
    const observed = await uow.run(scope.owner, { readOnly: true }, tx => contextRead.observeIndex(tx, readSet, selection));
    assert.equal(commits, 1);
    assert.equal(observed.ready, true);
    assert.equal(observed.cardPending, undefined);
    assert.equal(qualified, true, 'SQLite must qualify the stored vector before credential refusal');
    assert.equal(credentialRead, true);
    assert.equal(requests, 0);
  });
}
