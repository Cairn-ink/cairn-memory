import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { open } from 'node:fs/promises';
import { fstatSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { claude, codex } from '../../integrations/client/test/fixtures/raw-fixtures.mjs';
import { workerFixture } from '../../integrations/client/test/fixtures/local-worker-workspace.mjs';
import { localAuthorityInput } from '../../core/local-authority-input.mjs';
import { loadIdentity, readSession } from '../core-local/capture-state.mjs';
import { dispatchCapture } from '../core-local/capture-dispatch.mjs';

// Expire only the record producer, leaving the scanner and header checks live.
const bounds = new URL('../../integrations/client/raw/bounds.mjs', import.meta.url).href;
const producer = new URL('../../integrations/client/raw/message.mjs', import.meta.url).href;
const injected = bounds + '?deadline';
const hooks = registerHooks({
  resolve(specifier, context, next) {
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
const { createLocalRawWorker } = await import('../../integrations/client/raw/local-worker.mjs');
const { advanceCapture } = await import('../core-local/capture-progress.mjs');
const { prepareSession } = await import('../core-local/capture-hook.mjs');
const { openWorkerSource, sourceBudget } = await import('../core-local/capture-source.mjs');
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
  const { context } = f;
  const options = { ...f.options, authority: localAuthorityInput(f.options.expectedAuthority) };
  const operation = { check() {}, remaining: () => 110000, signal: new AbortController().signal };
  const identity = await loadIdentity(options, context, operation);
  t.after(() => identity.key.fill(0));
  const service = {
    enqueueCapture(_, input) { calls.push(input); return { status: 'accepted' }; },
    runCapture() { return { status: 'done', result: {} }; },
  };
  async function run(verifyFailure = false) {
    const cursor = await readSession(identity, client);
    const bytes = sourceBudget(operation);
    const opened = await openWorkerSource(context, operation, bytes);
    try {
      if (verifyFailure) {
        const read = opened.source.read;
        let reads = 0;
        opened.source.read = (...args) => {
          if (++reads === 2) throw Object.assign(new Error(), { reason: 'source_unavailable' });
          return read(...args);
        };
      }
      const session = await prepareSession({ options, context, identity, cursor, operation, opened, bytes });
      if (session.status) return session;
      return await advanceCapture({ options, identity, context, opened, cursor, operation, bytes,
        dispatch: (selection, message, recovering) =>
          dispatchCapture(service, {}, selection, message, operation.signal, recovering) });
    } finally { await opened.close(); }
  }
  function skipped() {
    try { return JSON.parse(readFileSync(path.replace(/\.json$/, '.record-limit.json'), 'utf8')).skippedOverLimitRecords; }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  }
  return { operation, identity, calls, run, cursor, initial, skipped, path, source: f.sourcePath, header: f.header, eof: statSync(f.sourcePath).size };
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

test('F4 worker deadline during cursor verification', async t => {
  const f = await fixture(t, 'codex', []);
  let reads;
  let stopped;
  f.operation.check = () => { if (stopped) throw Object.assign(new Error(stopped), { reason: stopped }); };
  const fire = () => { stopped = 'work_limit'; };
  await onRead(t, f.source, () => { if (++reads === 2) fire(); });
  for (let i = 1; i <= 3; i++) {
    reads = 0;
    stopped = null;
    const result = await f.run().catch(error => ({ reason: error.reason }));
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
  const failed = await f.run(true).catch(error => ({ reason: error.reason }));
  assert.equal(failed.reason, 'source_unavailable');
  const result = await f.run();
  assert.equal(result.reason, 'work_limit');
  assert.equal(result.consecutiveWorkLimits, undefined);
  assert.equal(streak(f), 1);
});

test('F5 setup recognizes the core-local durable marker', async t => {
  const { captureDiagnostics } = await import('../../packages/setup/lib/local-capture.mjs');
  const { mkdir, copyFile, rename } = await import('node:fs/promises');
  const { dirname, join } = await import('node:path');
  const f = await fixture(t, 'codex', []);
  writeFileSync(f.source, ' '.repeat(65537) + f.header);
  assert.equal((await f.run()).reason, 'record_limit');
  const root = dirname(f.source), client = join(root, 'capture', 'codex');
  await mkdir(client, { recursive: true, mode: 0o700 });
  await copyFile(join(root, 'installation-key'), join(client, 'identity.key'));
  await rename(f.identity.stateRoot, join(client, 'state'));
  assert.deepEqual(await captureDiagnostics(root, 'codex'), [0, 0, 1]);
});

// Drive the real hook controller and session lock with a synthetic binding and busy adapter.
async function boundHook(t, partial = false) {
  const { renameSync } = await import('node:fs');
  const { join } = await import('node:path');
  const f = workerFixture(t, { rows: [claude('synthetic followup')] });
  const root = f.workspace.path;
  if (partial) f.writeSource(['{'], { partial: true });
  assert.equal((await createLocalRawWorker(f.options).initialize({ ...f.context, start: 'beginning' })).status, 'ready');
  const path = join(root, 'state', 'sessions', f.cursor().sessionKey + '.json');
  renameSync(f.options.stateRoot, join(root, 'state'));
  renameSync(f.options.identityKeyPath, join(root, 'identity.key'));
  const { dev, ino } = statSync(root, { bigint: true });
  const binding = { authority: localAuthorityInput(f.options.expectedAuthority), sourceRoot: root,
    sourceIdentity: { device: String(dev), inode: String(ino) }, supportPath: f.context.pluginRoot };
  const hook = new URL('../core-local/capture-hook.mjs?bound', import.meta.url).href;
  const seam = hook + '-dependencies';
  const loader = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === hook && ['node:timers', './capture-binding.mjs', './capture-slot.mjs'].includes(specifier))
        return { shortCircuit: true, url: seam };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== seam) return next(url, context);
      return { format: 'module', shortCircuit: true, source: `
        export { clearTimeout } from 'node:timers';
        export let fire, binding;
        export function bind(value) { binding = value; }
        export function setTimeout(callback, ms) {
          if (ms === 153000) fire = callback;
          return globalThis.setTimeout(callback, ms);
        }
        export const withCaptureBinding = (root, _, signal, work) => work(binding, root);
        export const captureAdapter = () => ({ check() {}, run: async () => { throw Object.assign(new Error(), { code: 'storage_busy' }); } });
      ` };
    },
  });
  t.after(() => { loader.deregister(); expire(false); });
  const { runBoundCapture } = await import(hook);
  const deps = await import(seam);
  deps.bind(binding);
  const input = { directory: root, event: 'Stop', payload: { hook_event_name: 'Stop',
    session_id: f.context.sessionId, transcript_path: f.sourcePath } };
  return { path, source: f.sourcePath, fire: () => deps.fire(),
    run: (controller = new AbortController()) => runBoundCapture(input, controller.signal) };
}

test('F4a partial row at controller expiry during close', async t => {
  const f = await boundHook(t, true);
  await onRead(t, f.source, (_, handle) => {
    const close = handle.close.bind(handle);
    handle.close = () => { f.fire(); return close(); };
  });
  for (const count of [1, 2, 3]) {
    const result = await f.run();
    assert.equal(result.reason, 'partial_record');
    assert.equal(result.consecutiveWorkLimits, count === 3 ? 3 : undefined);
  }
  assert.equal(streak(f), 3);
});

test('F4b caller abort and deadlines on storage_busy rollback', async t => {
  const { withWriteObserver } = await import('../../integrations/client/private-state.mjs');
  const f = await boundHook(t);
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
    assert.equal(result.reason, 'busy');
    assert.equal(streak(f), count ?? 2);
    assert.equal(result.consecutiveWorkLimits, count >= 3 ? count : undefined);
  }
});

test('F4c caller abort during close after producer expiry', async t => {
  const f = await boundHook(t);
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
    assert.equal(result.reason, 'work_limit');
    assert.equal(streak(f), count ?? 2);
    assert.equal(result.consecutiveWorkLimits, count === 3 ? 3 : undefined);
  }
});
