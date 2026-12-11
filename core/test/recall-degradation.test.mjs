import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { openMemoryCore } from '../contract.mjs';
import { createMockRecallModel } from '../testing/mock-recall-model.mjs';
import { MemoryStoreError } from '../validation.mjs';
import { recallMemories } from '../recall.mjs';

const namespace = { ownerId: 'synthetic-degradation-owner', scope: 'personal', projectId: null };
const ref = (memory) => ({ memoryId: memory.id, revision: memory.revision });
const selected = (...memories) => ({ refs: memories.map(memory => ({ namespaceIndex: 0, ...ref(memory) })) });
const providerFailure = () => { throw new Error('synthetic provider unavailable'); };
const checkError = (result, code) => assert.deepEqual(result, { ok: false, error: { code, retryable: false } });
const ok = (result) => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };

function fixture(t, steps) {
  const workspace = createTestWorkspace(t, { prefix: 'recall-degradation-' });
  const path = join(workspace.path, 'memory.sqlite');
  const model = createMockRecallModel(steps);
  const core = openMemoryCore({ path, model });
  workspace.defer(() => core.close());
  const admit = (content, target = namespace) => ok(core.admit({ namespace: target, memory: { content, kind: 'fact' },
    receipts: [{ client: 'synthetic', sessionId: 'fixture', eventId: content, role: 'user', excerpt: content }] })).memory;
  const forget = (memory) => ok(core.forget({ namespace, memoryId: memory.id, expectedRevision: memory.revision }));
  const recall = (extra) => core.recall({ readSet: [namespace], query: 'cobalt telescope', ...extra });
  return { workspace, path, core, model, admit, forget, recall };
}

test('omitted and explicit false preserve the provider failure, including on an empty store', async t => {
  const f = fixture(t, { select: [providerFailure, providerFailure] });
  checkError(await f.recall(), 'recall_failed');
  checkError(await f.recall({ degradeOnModelFailure: false }), 'recall_failed');
  checkError(await f.recall({ degradeOnModelFailure: 'true' }), 'invalid_input');
  assert.deepEqual(f.model.calls.map(call => call.method), ['select', 'select']);
});

test('opt-in select failure on an empty store returns an empty degraded result', async t => {
  const f = fixture(t, { select: [providerFailure] });
  const result = ok(await f.recall({ degradeOnModelFailure: true }));
  assert.equal(result.degraded, 'model_unavailable');
  assert.deepEqual(result.memories, []);
  assert.deepEqual(f.model.calls.map(call => call.method), ['select']);
});

test('select failure returns query-ordered source evidence and excludes forgotten and foreign results', async t => {
  const f = fixture(t, { select: [() => { throw new MemoryStoreError('invalid_model_output'); }] });
  const second = f.admit('Telescope cleaning instructions.');
  const first = f.admit('Cobalt telescope cleaning instructions.');
  const forgotten = f.admit('Cobalt telescope private notes.');
  f.admit('Cobalt telescope lens notes.', { ...namespace, ownerId: 'synthetic-foreign-owner' });
  f.forget(forgotten);
  const contextMode = 'source-evidence';
  const result = ok(await f.recall({ degradeOnModelFailure: true, contextMode, limit: 2 }));
  assert.equal(result.degraded, 'model_unavailable');
  const exact = [first, second].map(memory => ok(f.core.fetch({ namespace, contextMode, refs: [ref(memory)] })).items[0]);
  assert.deepEqual(result.memories, exact);
  assert.deepEqual(result.memories.map(item => item.memory.id), [first.id, second.id]);
  assert.deepEqual(f.model.calls.map(call => call.method), ['select']);
});

test('second select failure uses the packed navigation order across both pages', async () => {
  const all = ['first', 'second', 'third'].map(id => ({ id, revision: 1, content: id }));
  const pages = [all.slice(0, 2), all.slice(2)];
  const model = createMockRecallModel({ select: [selected(all[1]), providerFailure], countTokens: () => 1 });
  const result = await recallMemories({ model, readSet: [namespace], query: 'synthetic', limit: 2, degradeOnModelFailure: true,
    map: () => {
      const items = pages.shift().map(memory => ({ type: 'unfiled', ref: ref(memory) }));
      return { ok: true, value: { items, exhausted: !pages.length, nextCursor: pages.length ? 'next' : null } };
    },
    fetch: ({ refs }) => ({ ok: true, value: { invalidRefs: [], exhausted: true,
      items: [{ memory: all.find(memory => memory.id === refs[0].memoryId), receipts: [] }] } }),
    finalize: (candidates, indices) => indices.map(index => candidates[index].memoryId),
  });
  assert.equal(result.degraded, 'model_unavailable');
  assert.deepEqual(result.memories, ['first', 'second']);
  assert.deepEqual(model.calls.map(call => call.method), ['select', 'select']);
});

test('rank timeout keeps the selected order under the original request limit', async t => {
  const f = fixture(t, { select: [() => selected(second, first)],
    rank: [() => { throw new MemoryStoreError('model_timeout'); }] });
  const first = f.admit('Cobalt telescope cleaning.');
  const second = f.admit('Cobalt telescope transport.');
  const result = ok(await f.recall({ degradeOnModelFailure: true, limit: 1 }));
  assert.equal(result.degraded, 'model_unavailable');
  assert.deepEqual(result.memories.map(item => item.memory.id), [second.id]);
  assert.deepEqual(f.model.calls.map(call => call.method), ['select', 'rank']);
});

test('degraded recall uses the same packed receipt limit as rank', async t => {
  const f = fixture(t, { select: [providerFailure], countTokens(text) {
    if (!text.startsWith('{')) return 1;
    const candidates = JSON.parse(text).input?.candidates;
    return candidates?.some(candidate => candidate.receipts.length > 1) ? 6001 : 1;
  } });
  const content = 'Cobalt telescope maintenance.';
  const { memory } = ok(f.core.admit({ namespace, memory: { content, kind: 'fact' },
    receipts: ['first', 'second', 'third'].map(eventId => ({ client: 'synthetic', sessionId: 'fixture', eventId,
      role: 'user', excerpt: `${content} ${eventId}` })) }));
  const result = ok(await f.recall({ degradeOnModelFailure: true }));
  assert.equal(result.degraded, 'model_unavailable');
  assert.deepEqual(result.memories.map(item => [item.memory.id, item.receipts.length, item.receiptsOmitted]), [[memory.id, 1, 2]]);
  assert.equal(result.recallTruncated.receiptListsCapped, 1);
  assert.deepEqual(f.model.calls.map(call => call.method), ['select']);
});

test('forget during a failing rank fences even a candidate outside the return limit', async t => {
  const f = fixture(t, { select: [() => selected(kept, forgotten)], rank: [() => {
    f.forget(forgotten);
    return providerFailure();
  }] });
  const kept = f.admit('Keep the telescope case.');
  const forgotten = f.admit('Cobalt telescope observations.');
  checkError(await f.recall({ degradeOnModelFailure: true, limit: 1 }), 'revision_conflict');
  assert.deepEqual(f.model.calls.map(call => call.method), ['select', 'rank']);
});

test('SQLite read errors and select reference validation still fail with degradation enabled', async t => {
  const f = fixture(t, { select: [selected({ id: 'not-in-map', revision: 1 })] });
  f.admit('Keep the telescope case.');
  checkError(await f.recall({ degradeOnModelFailure: true }), 'invalid_model_output');
  const db = new DatabaseSync(f.path);
  try { db.exec('ALTER TABLE memories RENAME TO unavailable_memories'); }
  finally { db.close(); }
  checkError(await f.recall({ degradeOnModelFailure: true }), 'storage_error');
  assert.deepEqual(f.model.calls.map(call => call.method), ['select']);
});
