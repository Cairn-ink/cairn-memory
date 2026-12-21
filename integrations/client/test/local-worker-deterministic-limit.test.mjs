import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { open } from 'node:fs/promises';
import { fstatSync, renameSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { claude, codex } from './fixtures/raw-fixtures.mjs';
import { workerFixture } from './fixtures/local-worker-workspace.mjs';
import { useCapture } from './fixtures/local-worker-retry-transport.mjs';

const transport = new URL('../raw/local-transport.mjs', import.meta.url).href;
const stub = new URL('./fixtures/local-worker-retry-transport.mjs', import.meta.url).href;

// Expire only the record producer, leaving the scanner and header checks live.
const bounds = new URL('../raw/bounds.mjs', import.meta.url).href;
const producer = new URL('../raw/message.mjs', import.meta.url).href;
const injected = bounds + '?deadline';
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (new URL(specifier, context.parentURL).href === transport) return next(stub, context);
    return next(context.parentURL === producer && specifier === './bounds.mjs' ? injected : specifier, context);
  },
  load(url, context, next) {
    if (url !== injected) return next(url, context);
    return { format: 'module', shortCircuit: true, source: `
      export * from ${JSON.stringify(bounds)};
      import { budget as original, refuse } from ${JSON.stringify(bounds)};
      let expired = false;
      export function expire(value) { expired = value; }
      export function budget(limits, signal) {
        if (expired === 'unmarked') return { ...original(limits, signal), check() { refuse('raw_source_resource_limit'); } };
        return original(expired ? { ...limits, deadlineMs: 0 } : limits, signal);
      }
    ` };
  },
});
const { expire } = await import(injected);
const { createLocalRawWorker } = await import('../raw/local-worker.mjs');
hooks.deregister();

async function fixture(t, client, rows, headerBytes) {
  const f = workerFixture(t, { client, rows: [] });
  if (headerBytes) {
    f.header = f.header.trimEnd().padEnd(headerBytes) + '\n';
    writeFileSync(f.sourcePath, f.header);
  }
  const start = client === 'codex' ? 'eof' : 'beginning';
  assert.equal((await createLocalRawWorker(f.options).initialize({ ...f.context, start })).status, 'ready');
  const path = f.cursorPath();
  const cursor = () => JSON.parse(readFileSync(path, 'utf8'));
  const initial = cursor().offset;
  if (headerBytes) writeFileSync(f.sourcePath, f.header + rows.map(row => JSON.stringify(row) + '\n').join(''));
  else f.writeSource(rows);
  // Separate the scan revision from any in-hook rewrite even on coarse filesystems.
  utimesSync(f.sourcePath, 1, 1);
  const calls = [];
  t.after(() => expire(false));
  useCapture(async request => {
    calls.push(request);
    return { status: 200, body: { version: 2, duplicate: false, memoryCount: 0, raw: {
      conversationId: 'synthetic-conversation', revision: 1,
      parts: request.messages.map(m => ({ messageId: m.id, index: m.part.index, saved: true, reason: null })),
    } } };
  });
  const run = () => createLocalRawWorker(f.options).run(f.context);
  function skipped() {
    try { return JSON.parse(readFileSync(path.replace(/\.json$/, '.record-limit.json'), 'utf8')).skippedOverLimitRecords; }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  }
  return { calls, run, cursor, initial, skipped, path, source: f.sourcePath, header: f.header, eof: statSync(f.sourcePath).size };
}

for (const [client, row] of [['claude-code', claude], ['codex', codex]]) {
  const normal = row('synthetic followup');
  for (const [label, metadata] of [
    ['(a) bounds.metadata exceeds 64 KiB', { ['x'.repeat(65537)]: 0 }],
    ['(b) json-stream.value exceeds maxDepth', Array.from({ length: 65 }).reduce(v => [v], 0)],
  ]) test(`${client} ${label}`, async t => {
    const f = await fixture(t, client, [{ ...row('synthetic omitted'), metadata }, normal]);
    let result;
    for (let i = 0; i < 4; i++) result = await f.run();
    assert.deepEqual(f.calls.flatMap(call => call.messages.map(m => m.content)), ['synthetic followup'],
      `normal turn missing or unexpected dispatch at ${f.cursor().offset} (${result.status}/${result.reason})`);
    assert.ok(!JSON.stringify(f.calls).includes('synthetic omitted'));
    assert.equal(f.cursor().offset, f.eof);
    assert.equal(f.skipped(), 1);
    assert.equal(result.skippedOverLimitRecords, 1);
  });

  for (const [label, attempts] of [['(c) deadline retries', 1], ['(d) repeated deadline becomes visible', 4]]) {
    test(`${client} ${label}`, async t => {
      const f = await fixture(t, client, [normal]);
      expire(true);
      for (let i = 1; i <= attempts; i++) {
        const result = await f.run();
        assert.equal(result.status, 'waiting');
        assert.equal(result.reason, 'work_limit');
        assert.equal(result.consecutiveWorkLimits, i >= 3 ? i : undefined);
        assert.equal(f.cursor().offset, f.initial);
        assert.equal(f.calls.length, 0);
        assert.equal(f.skipped(), 0);
      }
      expire(false);
      const result = await f.run();
      assert.equal(result.status, 'progress');
      assert.equal(result.consecutiveWorkLimits, undefined);
      assert.throws(() => readFileSync(f.path.replace(/\.json$/, '.work-limit.json')), { code: 'ENOENT' });
      assert.deepEqual(f.calls.flatMap(call => call.messages.map(m => m.content)), ['synthetic followup']);
      assert.equal(f.cursor().offset, f.eof);
      assert.equal(f.skipped(), 0);
    });
  }
}

test('codex oversized header blocks this session even after a normal turn', async t => {
  const f = await fixture(t, 'codex', []);
  writeFileSync(f.source, ' '.repeat(65537) + f.header);
  const result = await f.run();
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'record_limit');
  assert.equal(f.cursor().blockedReason, 'record_limit');
  // Restore the original anchor. The durable marker must still prevent capture.
  writeFileSync(f.source, f.header + JSON.stringify(codex('synthetic followup')) + '\n');
  const later = await f.run();
  assert.equal(later.status, 'blocked');
  assert.equal(later.reason, 'record_limit');
  assert.equal(f.cursor().offset, f.initial);
  assert.equal(f.skipped(), 0);
  assert.equal(f.calls.length, 0);
});

test('a different offset, source or rearm starts a new work-limit count', async t => {
  const f = await fixture(t, 'claude-code', [claude('synthetic followup')]);
  const path = f.path.replace(/\.json$/, '.work-limit.json');
  const expected = { consecutiveWorkLimits: 1, offset: f.initial, sourceIdentity: f.cursor().source.identity, rearmRevision: 0 };
  expire(true);
  for (const change of [{ offset: 1 }, { sourceIdentity: 'a'.repeat(64) }, { rearmRevision: 1 }]) {
    writeFileSync(path, JSON.stringify({ ...expected, consecutiveWorkLimits: 3, ...change }), { mode: 0o600 });
    assert.equal((await f.run()).consecutiveWorkLimits, undefined);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), expected);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});

const deep = JSON.stringify({ ...claude('synthetic omitted'), metadata: Array.from({ length: 65 }).reduce(v => [v], 0) });

async function onRead(t, path, observe) {
  const handle = await open(path);
  const prototype = Object.getPrototypeOf(handle), read = prototype.read, { ino, dev } = await handle.stat();
  await handle.close();
  t.mock.method(prototype, 'read', function (...args) {
    const stat = fstatSync(this.fd);
    if (stat.ino === ino && stat.dev === dev) observe(args[3], this);
    return read.apply(this, args);
  });
}

test('F1 same-length replacement before proof is retried', async t => {
  const f = await fixture(t, 'claude-code', [deep, claude('synthetic followup')]);
  let reads = 0;
  await onRead(t, f.source, position => {
    if (position === 0 && ++reads === 3) {
      const replacement = JSON.stringify(claude('synthetic replacement')).padEnd(deep.length);
      writeFileSync(f.source, replacement, { flag: 'r+' });
    }
  });
  await f.run();
  assert.ok(reads >= 3);
  assert.equal(f.skipped(), 0);
  assert.equal(f.cursor().offset, 0);
  assert.equal(f.cursor().blockedReason, null);
  assert.equal(f.calls.length, 0);
  await f.run();
  await f.run();
  assert.deepEqual(f.calls.flatMap(call => call.messages.map(m => m.content)), ['synthetic replacement', 'synthetic followup']);
});

test('F2 combined header charge blocks only when it overflows', async t => {
  for (const size of [64000, 65536]) {
    const f = await fixture(t, 'codex', [codex('synthetic followup')], size);
    const result = await f.run();
    assert.equal(result.status, size === 64000 ? 'progress' : 'blocked');
    if (size === 65536) {
      assert.equal(result.reason, 'record_limit');
      assert.equal(f.cursor().blockedReason, 'record_limit');
      assert.equal(f.cursor().offset, f.initial);
    }
    assert.equal(f.calls.length, Number(size === 64000));
    assert.equal(f.skipped(), 0);
  }
});

function streak(f) {
  return JSON.parse(readFileSync(f.path.replace(/\.json$/, '.work-limit.json'))).consecutiveWorkLimits;
}

test('F3 late depth failure at exactly 32 MiB including LF', async t => {
  const f = await fixture(t, 'claude-code', [deep.padStart(32 * 1024 * 1024 - 1), claude('synthetic followup')]);
  for (let i = 0; i < 3; i++) {
    assert.notEqual((await f.run()).status, 'blocked');
    assert.equal(f.cursor().blockedReason, null);
  }
  assert.equal(f.skipped(), 1);
  assert.equal(f.cursor().offset, f.eof);
  assert.deepEqual(f.calls.flatMap(call => call.messages.map(m => m.content)), ['synthetic followup']);
});

function deadline(t, host) {
  const original = globalThis.setTimeout;
  let fire;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (host ? ms > 90000 && ms <= 98000 : ms === 153000) fire = callback;
    return original(callback, ms, ...args);
  });
  return () => fire();
}

test('F4 host deadline counts through an intervening user cancellation', async t => {
  const { hostFixture } = await import('./fixtures/local-host-workspace.mjs');
  const { withLocalHostDependencies } = await import('../raw/local-host.mjs');
  const f = await hostFixture(t);
  assert.equal((await f.call('prepare')).status, 'ready');
  assert.equal((await f.call('initialize', { ...f.selection, start: 'beginning' })).status, 'ready');
  const fire = deadline(t, true);
  let stop, reads;
  await onRead(t, f.sourcePath, () => { if (++reads === 2) stop(); });
  for (const attempt of [1, 2, null, 3]) {
    const controller = new AbortController();
    reads = 0;
    stop = attempt ? fire : () => controller.abort();
    const result = await withLocalHostDependencies({ deadlineMs: 100000 },
      () => f.host.run(f.selection, { signal: controller.signal }));
    assert.equal(result.reason, attempt ? 'work_limit' : 'cancelled');
    assert.equal(result.worker.reason, 'cancelled');
    assert.equal(result.worker.consecutiveWorkLimits, attempt === 3 ? 3 : undefined);
  }
});

test('F4 worker deadline during cursor verification', async t => {
  const f = await fixture(t, 'codex', []);
  let reads;
  const fire = deadline(t, false);
  await onRead(t, f.source, () => { if (++reads === 2) fire(); });
  for (let i = 1; i <= 3; i++) {
    reads = 0;
    const result = await f.run();
    assert.equal(result.reason, 'work_limit');
    assert.equal(result.consecutiveWorkLimits, i === 3 ? 3 : undefined);
  }
  assert.equal(streak(f), 3);
});

test('F7 an intervening source failure breaks the streak', async t => {
  const f = await fixture(t, 'codex', [codex('synthetic followup')]);
  expire(true);
  for (let i = 0; i < 2; i++) assert.equal((await f.run()).reason, 'work_limit');
  assert.equal(streak(f), 2);
  renameSync(f.source, f.source + '.away');
  assert.equal((await f.run()).reason, 'source_unavailable');
  renameSync(f.source + '.away', f.source);
  const result = await f.run();
  assert.equal(result.reason, 'work_limit');
  assert.equal(result.consecutiveWorkLimits, undefined);
  assert.equal(streak(f), 1);
});

async function lateHost(t) {
  const { hostFixture } = await import('./fixtures/local-host-workspace.mjs');
  const { withLocalHostDependencies } = await import('../raw/local-host.mjs');
  const { readdirSync } = await import('node:fs');
  const f = await hostFixture(t);
  assert.equal((await f.call('prepare')).status, 'ready');
  assert.equal((await f.call('initialize', { ...f.selection, start: 'beginning' })).status, 'ready');
  const directory = f.stateRoot + '/sessions/';
  const path = directory + readdirSync(directory).find(name => /^[a-f0-9]{64}\.json$/u.test(name));
  const fire = deadline(t, true);
  t.after(() => expire(false));
  const run = (controller = new AbortController()) => withLocalHostDependencies({ deadlineMs: 100000 },
    () => f.host.run(f.selection, { signal: controller.signal }));
  return { path, run, fire, source: f.sourcePath };
}

test('F4a partial row at host expiry during source stat', async t => {
  const f = await lateHost(t);
  writeFileSync(f.source, '{');
  await onRead(t, f.source, (_, handle) => {
    const stat = handle.stat.bind(handle);
    handle.stat = (...args) => { f.fire(); return stat(...args); };
  });
  for (const count of [1, 2, 3]) {
    const result = await f.run();
    assert.equal(result.reason, 'work_limit');
    assert.equal(result.worker.reason, 'partial_record');
    assert.equal(result.worker.consecutiveWorkLimits, count === 3 ? 3 : undefined);
  }
  assert.equal(streak(f), 3);
});

test('F4b caller abort and deadlines on storage_busy rollback', async t => {
  const { withWriteObserver } = await import('../private-state.mjs');
  const f = await lateHost(t);
  useCapture(async () => ({ status: 409, body: { error: 'storage_busy' } }));
  let seed = true;
  await onRead(t, f.source, () => { if (seed) f.fire(); });
  for (const count of [1, 2]) {
    assert.equal((await f.run()).reason, 'work_limit');
    assert.equal(streak(f), count);
  }
  seed = false;
  for (const count of [null, 3, 4, 5]) {
    const controller = new AbortController();
    let dispatched = false;
    const result = await withWriteObserver(({ path }) => {
      if (path !== f.path) return;
      const state = JSON.parse(readFileSync(path)).pending?.state;
      if (state === 'dispatched') dispatched = true;
      if (dispatched && state === 'prepared') count ? f.fire() : controller.abort();
    }, () => f.run(controller));
    assert.equal(result.reason, count ? 'work_limit' : 'cancelled');
    assert.equal(result.worker.reason, 'processing');
    assert.equal(streak(f), count ?? 2);
    assert.equal(result.worker.consecutiveWorkLimits, count >= 3 ? count : undefined);
  }
});

test('F4c caller abort during close after producer expiry', async t => {
  const f = await lateHost(t);
  expire('unmarked');
  let abortOnClose = false;
  const controller = new AbortController();
  await onRead(t, f.source, (_, handle) => {
    const close = handle.close.bind(handle);
    handle.close = () => { if (abortOnClose) controller.abort(); return close(); };
  });
  for (const count of [1, 2, null, 3]) {
    abortOnClose = !count;
    const result = await f.run(count ? undefined : controller);
    assert.equal(result.worker.reason, 'work_limit');
    if (!count) assert.equal(result.reason, 'cancelled');
    assert.equal(streak(f), count ?? 2);
    assert.equal(result.worker.consecutiveWorkLimits, count === 3 ? 3 : undefined);
  }
});
