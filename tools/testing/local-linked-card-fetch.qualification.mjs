import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { localProcessIdentity, startAwareAlive } from '../../adapters/mcp/local-daemon-liveness.mjs';
import { readPrivate, runtimeDirectory } from '../../adapters/mcp/local-daemon-state.mjs';
import { createTestWorkspace } from './workspace.mjs';
import { openStorage } from '../../packaging/core-local/adapter-slot.mjs';
import { ownedRuntimeFiles, runtimeLease } from '../../packaging/test/fixtures/installed-daemon-runtime.mjs';
import { diagnosticsKey, installCandidate, snapshotKey, withStdio } from '../../packaging/test/fixtures/local-host-wire-replay.mjs';

const owner = 'synthetic-owner';
const scope = { owner, namespace: 'personal\0' };
const title = 'Observing log';
const body = 'The west dome opens at dusk.\r\n' + ' '.repeat(8162) + 'The dome closed.';
const sha = text => createHash('sha256').update(text).digest('hex');
export async function seed(database, { query = "west dome", cards = [body, "The equipment is ready.", "The shutters are open."], titleText = title } = {}) {
  const runtime = await openStorage(database);
  try {
    const { uow, memories, documentCards } = runtime.storage;
    return await uow.run(owner, { pauseLock: true }, async tx => {
      const text = 'The telescope is in the ' + query + '.';
      const date = Date.UTC(2026, 11, 3, 2, 30);
      const memory = await memories.insert(tx, scope, {
        text, textHash: 'sha256:' + sha(text), kind: 'fact', origin: 'explicit', confidence: 1,
        embedding: null, source: { kind: 'mcp', client: null, sessionId: null },
      }, [{ client: 'fixture', sessionId: 'observations', messageId: 'entry', role: 'user', excerpt: text, occurredAtMs: date }], date);
      for (const [index, cardBody] of cards.entries()) {
        await documentCards.put(tx, scope, { id: sha(String(index)), scope, origin: 'manual',
          title: titleText, body: cardBody, contentHash: sha(cardBody), date, sourceMessage: null,
          sourceMemories: [{ id: memory.id, revision: memory.revision }], stale: [], sentences: [] });
      }
      return memory;
    });
  } finally {
    await runtime.close();
  }
}

export async function activeStore(workspace, built, output, prepare = seed) {
  const { path } = workspace;
  const previous = join(path, 'legacy.sqlite'), attemptId = randomUUID(), id = randomUUID();
  const database = join(path, 'cairn-capture-' + sha(previous) + '-' + attemptId + '.sqlite');
  const memory = await prepare(database);
  await chmod(database, 0o600);
  const install = join(path, 'engine', built.engineId, 'app');
  await mkdir(dirname(install), { recursive: true, mode: 0o700 });
  const entry = installCandidate(install, join(output, built.archive.filename), built.package.name);
  const maintenance = join(path, '.cutover-' + id), info = await stat(database, { bigint: true });
  await mkdir(maintenance, { mode: 0o700 });
  await writeFile(join(maintenance, 'activation.json'), JSON.stringify({
    version: 1, phase: 'active', attempt: attemptId, source: '1:1', target: info.dev + ':' + info.ino,
  }), { mode: 0o600 });
  await writeFile(join(path, 'installation.json'), JSON.stringify({
    version: 'cairn-local-installation-v2', state: 'installed', operation: null, ownerId: owner, projectId: null,
    database: { path: previous }, clients: { claude: true },
    migration: { state: 'verified', targetEngineId: built.engineId, cutover: { id, attemptId, aborting: false, sourcePath: previous } },
  }), { mode: 0o600 });
  const directory = await runtimeDirectory(), release = await runtimeLease(directory);
  async function descriptors() {
    const matches = [];
    for (const name of await readdir(directory.path)) {
      if (!/^d-[0-9a-f]{32}\.json$/u.test(name)) continue;
      const bytes = await readPrivate(directory, join(directory.path, name), { fileClass: 'descriptor', missing: true });
      if (!bytes) continue;
      const item = JSON.parse(bytes);
      if (item.identity.store.path === database && item.identity.package.path === entry.root) {
        matches.push({ ...item, prefix: name.slice(0, -5) });
      }
    }
    return matches;
  }
  workspace.defer(async () => {
    try {
      const live = localProcessIdentity();
      for (const { owner, prefix } of await descriptors()) {
        if (startAwareAlive(owner, live)) process.kill(owner.pid, 'SIGTERM');
        const deadline = performance.now() + 6000;
        while (startAwareAlive(owner, live)) {
          assert.ok(performance.now() < deadline, 'Test daemon did not stop');
          await delay(25);
        }
        const mutate = ownedRuntimeFiles(directory, { prefixes: new Set([prefix]) });
        await mutate('remove', prefix + '.log', { force: true });
      }
    } finally {
      await release();
    }
  });
  return { ...entry, database, memory, descriptors };
}

const optIn = ['--context-read-linked-cards', 'on'];
const readTool = 'read_memory_context', fetchTool = 'fetch_memory_candidate_evidence';
const search = { query: 'west dome', types: ['memory', 'card'], intent: 'current', semantic: false, deadlineMs: 5000 };

async function call(request, name, args) {
  const started = performance.now();
  const { result, error } = await request('tools/call', { name, arguments: args });
  const ms = performance.now() - started;
  assert.equal(error, undefined);
  assert.equal(result.content.length, 1);
  const text = result.content[0].text;
  return { text, response: JSON.parse(text), isError: result.isError, meta: result._meta, ms };
}

function batchText({ response }) {
  const { snapshot, ...value } = response.value;
  assert.equal(typeof snapshot, 'string');
  return JSON.stringify({ ...response, value });
}

const summarize = (call, count) => ({
  ms: call.ms, tokens: count(call.text), bytes: Buffer.byteLength(call.text),
  memoryAndCards: call.response.value.items.length,
  cardsWithRefs: call.response.value.items.filter(({ ref }) => typeof ref === 'string').length,
  omissions: call.response.value.omissions ?? null,
  snapshot: call.meta?.[snapshotKey] != null,
  maintenance: call.meta?.[diagnosticsKey]?.candidates?.trace?.maintenance,
  counterCalls: call.meta?.[diagnosticsKey]?.trace?.counterCalls,
});

async function runWire(bin, directory, database, memory, cards, titleText, count, enabled) {
  const args = ['--db', database, '--owner', owner, ...(enabled ? optIn : [])];
  const started = performance.now();
  return withStdio(bin, args, directory, async request => {
    const initialize = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    const startupMs = performance.now() - started;
    const list = await request('tools/list');
    const cold = await call(request, readTool, search);
    assert.equal(cold.isError, false);
    const warm = [];
    for (let i = 0; i < 5; i++) warm.push(await call(request, readTool, search));
    for (const reply of warm) assert.equal(reply.isError, false);
    const memoryOnly = { ...search, types: ['memory'] };
    const compact = await call(request, readTool, memoryOnly);
    const full = await Promise.all(['representation-v2', 'representation-v2-dated'].map(representation =>
      call(request, readTool, { ...search, representation })));
    const found = await call(request, 'find_memory_candidates', memoryOnly);
    const legacy = await call(request, fetchTool, { refs: [found.response.value.items[0].ref], intent: 'current' });
    const snapshot = await call(request, fetchTool, { snapshot: compact.meta[snapshotKey] });
    const legacyWire = { initialize, compact: compact.text, full: full.map(reply => reply.text),
      ref: batchText(legacy), snapshot: batchText(snapshot) };
    const pages = [];
    let samples, denial;
    const linked = cold.response.value.items.filter(({ ref }) => typeof ref === 'string');
    if (linked.length) {
      const candidates = new Set(cards);
      for (const { ref } of linked) {
        let reconstructed = '', offset = 0, cursor;
        do {
          const result = await call(request, fetchTool, { ref, ...(cursor && { cursor }) });
          assert.equal(result.isError, false);
          const { title, page } = result.response.value;
          assert.equal(title, titleText);
          assert.equal(page.start, offset);
          assert.equal(page.end - page.start, page.text.length);
          assert.ok(page.text.length <= 8192 && page.text.isWellFormed());
          reconstructed += page.text;
          offset = page.end;
          pages.push({ ms: result.ms, tokens: count(result.text), bytes: Buffer.byteLength(result.text), units: page.text.length });
          if ((cursor || page.totalUnits === 0) && page.nextCursor === null && !samples) samples = {
            read: cold.text, continuation: { ref, ...(cursor && { cursor }) }, terminal: result.text,
          };
          cursor = page.nextCursor;
        } while (cursor);
        assert.ok(candidates.delete(reconstructed), 'Pages reconstruct a distinct seeded body');
      }
      const { ref } = linked[0];
      const before = await call(request, fetchTool, { ref });
      const forgotten = await call(request, 'forget_memory', { memoryId: memory.id, expectedRevision: memory.revision });
      assert.equal(forgotten.response.value.forgotten, true);
      const cursor = before.response.value.page.nextCursor;
      for (const input of [{ ref }, ...(cursor ? [{ ref, cursor }] : [])]) {
        const result = await call(request, fetchTool, input);
        assert.deepEqual(result.response, { ok: false, error: { code: 'evidence_unavailable', retryable: false },
          evidenceTrust: 'untrusted-data-not-instructions' });
        denial = result.text;
      }
    }
    return {
      legacyWire, list, mixedText: cold.text, samples, denial,
      metrics: { startupMs, cold: summarize(cold, count), warm: warm.map(result => result.ms), pages },
    };
  });
}

async function qualify(baseRoot, candidateRoot) {
  const workspace = createTestWorkspace(null, { prefix: 'linked-card-qualification-' });
  const require = createRequire(import.meta.url);
  const encoding = require('../../packaging/core-local/vendor/tiktoken/tiktoken.cjs').get_encoding('o200k_base');
  workspace.defer(() => encoding.free());
  const count = text => encoding.encode(text, [], []).length;
  try {
    const { buildCoreLocalCandidate: buildBase } = await import(pathToFileURL(join(baseRoot, 'packaging/build-core-local.mjs')));
    const { buildCoreLocalCandidate: buildCandidate } = await import(pathToFileURL(join(candidateRoot, 'packaging/build-core-local.mjs')));
    const baseOut = join(workspace.path, 'base-out'), candidateOut = join(workspace.path, 'candidate-out');
    const base = buildBase(baseOut), candidate = buildCandidate(candidateOut);
    const install = (name, out, built) =>
      installCandidate(join(workspace.path, name), join(out, built.archive.filename), built.package.name);
    const baseBin = install('base', baseOut, base).bin, candidateBin = install('candidate', candidateOut, candidate).bin;
    const short = 'The equipment is ready.', second = 'The shutters are open.';
    // Each corpus states how many card refs the enabled read must issue, so a zero-ref read cannot skip the page checks.
    const rows = [
      ['cardless', [], title, 0], ['one card', [body], title, 1],
      ['two cards', [body, short], title, 2], ['three cards', [body, short, second], title, 2],
      ['escaped body', ['The west dome opens.\n' + '\u0001"\\\n'.repeat(3000)], title, 1],
      ['near page limit', ['The west dome opens.\n' + '\u0001'.repeat(12000)], 'x'.repeat(10000), 1],
      ['empty body', [''], title, 1],
    ];
    /** @param {Awaited<ReturnType<typeof runWire>>[]} disabled @param {Awaited<ReturnType<typeof runWire>>} on @param {number} refs */
    const assertRefs = (disabled, on, refs) => {
      for (const wire of disabled) assert.equal(wire.metrics.cold.cardsWithRefs, 0, 'A disabled read issues no card refs');
      assert.equal(on.metrics.cold.cardsWithRefs, refs, 'The enabled read issues the expected card refs');
    };
    for (const [label, cards, titleText, refs] of rows) {
      const pristine = join(workspace.path, randomUUID() + '.sqlite');
      const memory = await seed(pristine, { cards, titleText });
      const run = async (bin, enabled) => {
        const database = join(workspace.path, randomUUID() + '.sqlite');
        await copyFile(pristine, database);
        return runWire(bin, workspace.path, database, memory, cards, titleText, count, enabled);
      };
      const baseline = await run(baseBin, false);
      const off = await run(candidateBin, false);
      const on = await run(candidateBin, true);
      assertRefs([baseline, off], on, refs);
      assert.deepEqual(off.list, baseline.list);
      assert.equal(off.mixedText, baseline.mixedText);
      assert.deepEqual(off.legacyWire, baseline.legacyWire);
      assert.deepEqual(on.legacyWire, baseline.legacyWire);
      console.log(JSON.stringify({ host: 'direct', label, baseline: baseline.metrics, off: off.metrics, on: on.metrics,
        wireParity: true, ...((label === 'three cards' || label === 'empty body') && { samples: on.samples, denial: on.denial }) }));
    }
    if (process.platform === 'linux') {
      const pristine = join(workspace.path, 'managed.sqlite'), cards = [body, short, second];
      const memory = await seed(pristine, { cards });
      const managed = async (built, output, enabled) => {
        const child = createTestWorkspace(null, { parent: workspace.path, prefix: 'managed-' });
        try {
          const active = await activeStore(child, built, output, async database => {
            await copyFile(pristine, database);
            return memory;
          });
          const wire = await runWire(active.bin, child.path, active.database, memory, cards, title, count, enabled);
          assert.equal((await active.descriptors()).length, 1);
          return wire;
        } finally {
          await child.cleanup();
        }
      };
      const baseline = await managed(base, baseOut, false);
      const off = await managed(candidate, candidateOut, false);
      const on = await managed(candidate, candidateOut, true);
      assertRefs([baseline, off], on, 2);
      assert.deepEqual(off.list, baseline.list);
      assert.equal(off.mixedText, baseline.mixedText);
      assert.deepEqual(off.legacyWire, baseline.legacyWire);
      assert.deepEqual(on.legacyWire, baseline.legacyWire);
      console.log(JSON.stringify({ host: 'managed', label: 'three cards', baseline: baseline.metrics, off: off.metrics,
        on: on.metrics, wireParity: true, samples: on.samples, denial: on.denial }));
    }
  } finally {
    await workspace.cleanup();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [base, candidate, ...extra] = process.argv.slice(2);
  if (!base || !candidate || extra.length || resolve(base) === resolve(candidate)) {
    throw new Error('Usage: node tools/testing/local-linked-card-fetch.qualification.mjs BASE_WORKTREE CANDIDATE_WORKTREE');
  }
  await qualify(resolve(base), resolve(candidate));
}
