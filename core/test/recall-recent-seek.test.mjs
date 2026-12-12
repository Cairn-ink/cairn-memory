import assert from 'node:assert/strict';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import test from 'node:test';
import { createMemoryRuntime } from '../runtime.mjs';
import { fingerprint } from '../validation.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';

const ns = { ownerId: 'synthetic', scope: 'project', projectId: 'one' };
const chunk = 5;
const range = n => Array.from({ length: n }, (_, i) => i);
const binary = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const recent = (a, b) => binary(b.created_at, a.created_at) || binary(a.id, b.id);

function fixture(t) {
  const workspace = createTestWorkspace(t);
  let db;
  const runtime = createMemoryRuntime({ path: join(workspace.path, 'store.sqlite') },
    { localControls: true, attachRaw(connection) { db = connection; } });
  workspace.defer(() => runtime.close());
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 29);
  const candidates = [], models = [];
  function seed(n, { namespace = ns, source = candidates.length, hidden = [], limit = chunk,
    time = i => String(i % 4) } = {}) {
    const content = 'Observation ' + source;
    const receipts = range(n).map(i => ({ client: 'test', sessionId: 'synthetic', eventId: source + '-' + i,
      role: 'user', excerpt: 'Evidence ' + i }));
    const { memory } = runtime.admit(namespace, { content, fingerprint: fingerprint(content),
      kind: 'fact', origin: 'explicit', confidence: 1, receipts });
    const update = db.prepare('UPDATE receipts SET created_at=? WHERE memory_id=? AND event_id=?');
    for (const i of range(n)) update.run(time(i), memory.id, receipts[i].eventId);
    const rows = db.prepare('SELECT * FROM receipts WHERE memory_id=?').all(memory.id).sort(recent);
    const marker = db.prepare('INSERT INTO suppressed VALUES(?,?,?,?)');
    for (const i of hidden) marker.run(namespace.ownerId, namespace.scope, namespace.projectId, 'rs1:i:' + rows[i].receipt_key);
    candidates.push({ namespace, memoryId: memory.id, revision: memory.revision, receiptLimit: limit, receiptOrder: 'recent' });
    models.push({ rows, hidden: new Set(hidden), limit, memory });
    return candidates.length - 1;
  }
  return { db, runtime, candidates, models, seed };
}

// The final snapshot does not serialize its physical offsets or its refill
// cursor. Observe the private page metadata and executed SQL for this call only.
function observe({ runtime, candidates }, selected) {
  const calls = [], positions = [];
  const set = WeakMap.prototype.set;
  const methods = ['all', 'get', 'iterate', 'run'].map(key => [key, StatementSync.prototype[key]]);
  try {
    WeakMap.prototype.set = function(key, value) {
      if (Array.isArray(key) && Array.isArray(value?.offsets) && 'end' in value) positions.push(value);
      return set.call(this, key, value);
    };
    for (const [key, method] of methods) StatementSync.prototype[key] = function(...args) {
      if (/\breceipts\b/i.test(this.sourceSQL)) calls.push({ sql: this.sourceSQL, args });
      return Reflect.apply(method, this, args);
    };
    return { items: runtime.recallSnapshot(candidates, selected), calls, positions };
  } finally {
    WeakMap.prototype.set = set;
    for (const [key, method] of methods) StatementSync.prototype[key] = method;
  }
}

function reference({ rows, hidden, limit, memory }) {
  const allowed = rows.map((row, i) => ({ row, offset: i + 1 })).filter((_, i) => !hidden.has(i));
  const page = allowed.slice(0, limit);
  const offsets = page.map(entry => entry.offset);
  // A refill consumes its whole physical chunk, including any unused tail.
  const end = page.length < limit ? rows.length : Math.min(rows.length, Math.ceil(offsets.at(-1) / limit) * limit);
  const complete = allowed.length < limit || (allowed.length === limit && end === rows.length && end % limit !== 0);
  const withheld = [...hidden].some(i => i < end);
  if (withheld && complete && offsets.length) offsets[offsets.length - 1] = end;
  const receipts = page.map(({ row }) => ({ id: row.id, client: row.client, sessionId: row.session_id,
    eventId: row.event_id, role: row.role, excerpt: row.excerpt, createdAt: row.created_at }));
  if (!receipts.length && withheld) receipts.push({ id: 'withheld', client: 'withheld', sessionId: 'withheld',
    eventId: 'withheld', role: 'user', excerpt: '[source not available]', createdAt: memory.created_at });
  return { receipts, positions: { offsets, end, complete, withheld }, omitted: rows.length - page.length };
}

test('recent snapshot matches sorted receipt pages, physical offsets and continuations', t => {
  const f = fixture(t);
  for (const n of [0, 1, chunk - 1, chunk, chunk + 1, 3 * chunk]) f.seed(n);
  f.seed(chunk + 2, { hidden: [0, chunk + 1] });
  f.seed(3 * chunk, { time: () => 'tie', hidden: [0, chunk - 1, chunk, 2 * chunk - 1] });
  f.seed(3 * chunk, { time: i => i < 2 ? 'later' : '', hidden: range(2 * chunk) });
  f.seed(3 * chunk, { time: () => '', hidden: [0, chunk - 1] });
  f.seed(chunk, { hidden: range(chunk) });
  f.seed(3 * chunk, { time: i => i % 2 ? '\u{10000}' : '\ue000', limit: 3 });
  // Memory and receipt primary keys are global. Identical source ids and
  // receipt keys in other namespaces must not inherit the project marker.
  const marked = f.seed(chunk, { source: 'shared', hidden: range(chunk) });
  for (const namespace of [{ ...ns, projectId: 'two' }, { ...ns, scope: 'personal', projectId: '' },
    { ...ns, ownerId: 'other' }]) f.seed(chunk, { namespace, source: 'shared' });
  const selected = range(f.candidates.length).reverse();
  f.seed(3 * chunk); // not selected
  const { items, positions, calls } = observe(f, selected);
  assert.equal(items.length, selected.length);
  for (const [slot, index] of selected.entries()) {
    const model = f.models[index], expected = reference(model), item = items[slot];
    assert.equal(item.memory.id, model.memory.id);
    assert.deepEqual(item.receipts, expected.receipts, 'receipts for ' + index);
    assert.equal(item.receiptCount, model.rows.length);
    assert.equal(item.receiptsOmitted, expected.omitted);
    assert.deepEqual(positions[slot], expected.positions, 'page for ' + index);
  }
  // Compare each actual physical key across refills, including the next id
  // after an empty timestamp. The per-Memory ordinal defines the DB order.
  const { sql, args } = calls.find(call => /\bWITH RECURSIVE\b/i.test(call.sql));
  const walked = selected.map(() => []);
  for (const row of f.db.prepare(sql).all(...args)) {
    if (row.physical) walked[row.slot][row.physical - 1] = [row.created_at, row.id];
  }
  for (const [slot, index] of selected.entries()) {
    const model = f.models[index];
    assert.deepEqual(walked[slot], model.rows.slice(0, reference(model).positions.end).map(r => [r.created_at, r.id]));
  }
  const wrong = { ...f.candidates[marked], namespace: f.candidates[marked + 1].namespace };
  assert.throws(() => f.runtime.recallSnapshot([wrong], [0]), { code: 'revision_conflict' });
});

test('recent time and tie seeks use the covering index without a receipt sort', t => {
  const f = fixture(t);
  f.seed(3 * chunk, { hidden: [0] });
  f.seed(3 * chunk, { time: () => 'tie' });
  const { calls } = observe(f, [0, 1]);
  const { sql, args } = calls.find(call => /ORDER BY (?:\w+\.)?created_at DESC/i.test(call.sql));
  const details = f.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail).join('\n');
  assert.doesNotMatch(details, /USE TEMP B-TREE/);
  assert.match(details, /SEARCH \w+ USING COVERING INDEX memory_receipts \(memory_id=\? AND created_at<\?\)/);
  assert.match(details, /SEARCH \w+ USING COVERING INDEX memory_receipts \(memory_id=\? AND created_at=\? AND id>\?\)/);
});

test('one recent walk and one marker lookup serve both one and 24 selected Memories', t => {
  const f = fixture(t);
  for (const i of range(24)) f.seed(2 * chunk, { hidden: i % 2 ? [] : [0, chunk - 1] });
  for (const n of [24, 1]) {
    const { items, calls } = observe(f, range(n));
    assert.equal(items.length, n);
    assert.ok(items.every(item => item.receipts.length === chunk));
    assert.equal(calls.length, 2, 'receipt statements for ' + n + ' selected');
    assert.equal(calls.filter(call => /receipt_marker_keys/.test(call.sql)).length, 1);
    assert.equal(calls.filter(call => /WITH RECURSIVE/i.test(call.sql)).length, 1);
  }
});
