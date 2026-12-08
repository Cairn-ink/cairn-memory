import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createLocalSharedRuntime as createSharedRuntime } from '../local-shared-runtime.mjs';
import { createCairnServer, createLocalCairnRuntime } from '../server.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { openMemoryCore } from '../../../core/contract.mjs';
import { createCommitDispatcher } from '../../../core/commit-dispatch.mjs';
import { createFakeEmbedder } from '../../../core/context-read-embedder.mjs';
import { observeContextMaintenance } from '../../../core/context-read-facade.mjs';
import { createContextReadAccess } from '../context-read-access.mjs';
import { ns, counter, query, ok, streams, connect, context } from './local-shared-support.mjs';
import { workspace as daemonWorkspace, ns as daemonNs, query as daemonQuery } from './local-daemon-support.mjs';
import { runDaemonCommand, startAwareAlive } from '../local-daemon-liveness.mjs';

// A shared host builds the context-read index when it starts, so the first
// read neither creates the sidecar nor rebuilds the projection inside its own
// deadline. The control shows the same first read on a host without it.
const createLocalSharedRuntime = options => createSharedRuntime(options, { strict: true });
const sidecarOf = path => path + '.context-read-v1.sqlite';

async function seed(t, count) {
  const w = createTestWorkspace(t), path = join(w.path, 'synthetic-warm.sqlite');
  await seedStore(path, count, ns);
  assert.equal(existsSync(sidecarOf(path)), false, 'the seeded store starts without a context-read sidecar');
  return { w, path };
}
async function seedStore(path, count, namespace) {
  // Fixture preparation only: the seeding handle skips fsync on each commit.
  // The hosts under test open their own handles with default durability.
  const nativePrepare = DatabaseSync.prototype.prepare, opened = new Set();
  DatabaseSync.prototype.prepare = function (...parameters) { opened.add(this); return nativePrepare.apply(this, parameters); };
  let core;
  try { core = openMemoryCore({ path }); }
  finally { DatabaseSync.prototype.prepare = nativePrepare; }
  for (const db of opened) if (db.isOpen && nativePrepare.call(db, 'PRAGMA database_list').all().some(row => row.file === path)) db.exec('PRAGMA synchronous=OFF');
  try {
    for (let i = 0; i < count; i++) ok(await core.admit({ namespace,
      memory: { content: 'Synthetic cobalt telescope note ' + i, kind: 'fact' },
      receipts: [{ client: 'synthetic', sessionId: 'warm', eventId: String(i), role: 'user', excerpt: 'Synthetic receipt ' + i }] }));
  } finally { core.close(); }
}
const maintenanceOf = read => read.diagnostics.candidates.trace.maintenance;

test('the first read on a new shared host finds the context index already built', { timeout: 20000 }, async t => {
  const { w, path } = await seed(t, 40);
  const host = createLocalSharedRuntime({ path, namespace: ns, contextCounter: counter });
  w.defer(() => host.close());
  const { client } = await connect(t, host);
  const first = await context(client);
  assert.equal(maintenanceOf(first).transformed, 0, 'the first read transformed nothing');
  assert.equal(maintenanceOf(first).writeTransactions, 0, 'the first read wrote nothing to the index');
  assert.ok(first.value.items.length > 0, 'the first read returns the seeded memories: ' +
    JSON.stringify({ status: first.value.status, coverage: first.diagnostics.coverage, candidates: first.diagnostics.candidates.coverage }));
  assert.equal(existsSync(sidecarOf(path)), true);
});

// The stdio server has no shared dispatcher and keeps the old first-read path.
async function unwarmedClient(w, path) {
  const server = createCairnServer({ path, namespace: ns, contextCounter: counter, raw: false });
  const [serverSide, clientSide] = streams(), client = new Client({ name: 'synthetic-warm-control', version: '1' });
  w.defer(async () => { await client.close(); await server.close(); serverSide.destroy(); clientSide.destroy(); });
  await server.connect(new StdioServerTransport(serverSide, serverSide));
  await client.connect(new StdioServerTransport(clientSide, clientSide));
  return client;
}

test('control: a host without the start-up build rebuilds every memory in its first read', { timeout: 20000 }, async t => {
  const { w, path } = await seed(t, 40);
  const first = await context(await unwarmedClient(w, path));
  assert.equal(maintenanceOf(first).transformed, 40, 'without the start-up build the first read transforms all 40');
});

test('the start-up build continues past one 1024-item pass; without it the first read is refused', { timeout: 60000 }, async t => {
  const control = await seed(t, 1100);
  const refused = await (await unwarmedClient(control.w, control.path)).callTool({ name: 'read_memory_context', arguments: query });
  assert.equal(refused.isError, true, 'control: one read cannot rebuild 1100 memories');
  assert.equal(JSON.parse(refused.content[0].text).error.code, 'index_unavailable');
  const { w, path } = await seed(t, 1100);
  const host = createLocalSharedRuntime({ path, namespace: ns, contextCounter: counter, raw: false });
  w.defer(() => host.close());
  const { client } = await connect(t, host);
  const first = await context(client);
  assert.equal(maintenanceOf(first).transformed, 0, 'the first read transformed nothing');
  assert.equal(first.diagnostics.candidates.coverage.maintenance.state, 'ready');
});

test('combined and single-type views are built when cards are configured', { timeout: 20000 }, async t => {
  const { w, path } = await seed(t, 12);
  const host = createLocalSharedRuntime({ path, namespace: ns, contextCounter: counter, privateCards: 'local-v1', raw: false });
  w.defer(() => host.close());
  const { client } = await connect(t, host);
  for (const types of [['memory', 'card'], ['memory'], ['card']]) {
    const read = await context(client, { ...query, types });
    assert.equal(maintenanceOf(read).transformed, 0, 'view ' + JSON.stringify(types) + ' was built at start');
  }
});

test('with an embedder the start-up build still runs, lexical only', { timeout: 20000 }, async t => {
  const { w, path } = await seed(t, 12);
  const host = createLocalSharedRuntime({ path, namespace: ns, contextCounter: counter, raw: false,
    contextEmbedding: { embedder: createFakeEmbedder(), policy: { family: 'hosted', maxRequests: 10000, maxUsd: 1, estimateUsd: () => 0 } } });
  w.defer(() => host.close());
  const { client } = await connect(t, host);
  const first = await context(client);
  assert.equal(maintenanceOf(first).transformed, 0);
});

// The start-up passes use this seam; document embeddings stay with the upkeep loop.
for (const vectors of [false, true]) {
  test(`a keyed host refresh ${vectors ? 'embeds documents (control)' : 'with vectors: false embeds nothing'}`, { timeout: 20000 }, async t => {
    const { w, path } = await seed(t, 12);
    const embedder = createFakeEmbedder(), calls = [];
    const counted = { ...embedder, async embed(texts, options) { calls.push(texts.length); return embedder.embed(texts, options); } };
    const access = createContextReadAccess(ns, false, { maintenance: true });
    const core = createCommitDispatcher({ strict: true }).open(() => openMemoryCore({ path, raw: false,
      contextRead: { ...access.configuration, embedder: counted, counter,
        policy: { family: 'local', maxRequests: 10000, maxUsd: 1, estimateUsd: () => 0 } } }));
    w.defer(() => core.close());
    const { result } = await observeContextMaintenance(() => access.call(core, 'refreshContextIndex', {
      readSet: [ns], types: ['memory'], intent: 'current', budget: { maxItems: 256, maxMs: 5000 },
    }), { host: true, vectors });
    const value = ok(result);
    assert.equal(value.progress.transformed, 12);
    if (vectors) {
      assert.ok(value.progress.embeddingAttempts > 0 && calls.length > 0, JSON.stringify(value.progress));
    } else {
      assert.equal(value.status, 'partial');
      assert.equal(value.progress.embeddingAttempts, 0);
      assert.deepEqual(calls, []);
    }
  });
}

test('closing right after start waits for the start-up build and closes cleanly', { timeout: 20000 }, async t => {
  const { path } = await seed(t, 40);
  const failures = [], record = error => failures.push(error);
  process.on('unhandledRejection', record); t.after(() => process.off('unhandledRejection', record));
  const host = createLocalSharedRuntime({ path, namespace: ns, contextCounter: counter });
  const [serverSide, clientSide] = streams();
  host.attach(serverSide, serverSide);
  await host.close();
  serverSide.destroy(); clientSide.destroy();
  assert.equal(host.inspect().runtime.state, 'closed');
  assert.deepEqual(failures, []);
});

test('a store that cannot hold a sidecar still becomes ready', { timeout: 20000 }, async () => {
  const dispatcher = createCommitDispatcher({ strict: true });
  const runtime = dispatcher.open(() => createLocalCairnRuntime({ path: ':memory:', namespace: ns, contextCounter: counter, raw: false }, { dispatcher }));
  try { assert.equal(await runtime.ready, true); await runtime.warmed; }
  finally { await runtime.close(); }
  assert.equal(runtime.inspect().state, 'closed');
});

// Large enough that the start-up build is still running when the calls below
// arrive (about 2.5 s on a developer machine); the assertions are about order.
const LARGE = 5000;
const settled = promise => { const state = { done: false }; state.promise = promise.finally(() => { state.done = true; state.at = performance.now(); }); return state; };

test('a save during the start-up build does not wait for it; a context read does', { timeout: 120000 }, async t => {
  const { w, path } = await seed(t, LARGE);
  const host = createLocalSharedRuntime({ path, namespace: ns, contextCounter: counter });
  w.defer(() => host.close());
  const { client } = await connect(t, host);
  const started = performance.now();
  const read = settled(client.callTool({ name: 'read_memory_context', arguments: query }));
  const save = await client.callTool({ name: 'remember_memory', arguments: { content: 'Synthetic save during the start-up build', kind: 'fact' } });
  const saved = performance.now();
  assert.equal(save.isError ?? false, false, JSON.stringify(save));
  assert.equal(read.done, false, 'the read still waits for the build after the save returned in ' + Math.round(saved - started) + ' ms');
  await read.promise;
  assert.ok(read.at - saved > 500, 'the save returned well before the build: ' + JSON.stringify({ save: saved - started, read: read.at - started }));
});

// The daemon's shutdown order: close every connection, wait for in-flight calls
// to drain, then close the host (which ends the start-up build at its next pass).
test('closing the connection releases a read that waits for the start-up build', { timeout: 120000 }, async t => {
  const { w, path } = await seed(t, LARGE);
  const host = createLocalSharedRuntime({ path, namespace: ns, contextCounter: counter });
  w.defer(() => host.close());
  const { client, handle } = await connect(t, host);
  const read = settled(client.callTool({ name: 'read_memory_context', arguments: query }).catch(error => ({ error })));
  while (host.inspect().inFlight === 0) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(read.done, false, 'the read is waiting for the build');
  const closedAt = performance.now();
  await handle.close();
  while (host.inspect().inFlight > 0) {
    assert.ok(performance.now() - closedAt < 1000, 'the waiting call is released when its connection closes');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const drained = performance.now();
  await host.close();
  assert.ok(performance.now() - drained < 2000, 'closing the host ends the build within about one pass');
  assert.equal(host.inspect().runtime.state, 'closed');
});

test('daemon stop right after start, with a read waiting for the build, exits within the grace', { timeout: 120000 }, async t => {
  const w = await daemonWorkspace(t);
  await seedStore(w.path, LARGE, daemonNs);
  const a = w.forward(); a.release(); const descriptor = await w.connect(a);
  const pending = a.request('tools/call', { name: 'read_memory_context', arguments: daemonQuery }).catch(error => ({ error }));
  await new Promise(resolve => setTimeout(resolve, 300));
  // One second is shorter than the build here and longer than one pass plus
  // the close: a stop that waited for the build would report still_running.
  let stdout = '';
  assert.equal(await runDaemonCommand(['stop', '--db', w.path], { root: join(w.root, 'run'), graceMs: 1000, write: text => { stdout += text; } }), 0);
  assert.deepEqual(JSON.parse(stdout), { stopped: 1, still_running: 0 });
  assert.equal(startAwareAlive(descriptor.owner), false);
  await pending;
});
