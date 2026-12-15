import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { localProcessIdentity, startAwareAlive } from '../../adapters/mcp/local-daemon-liveness.mjs';
import { readPrivate, runtimeDirectory } from '../../adapters/mcp/local-daemon-state.mjs';
import { buildDocumentCard } from '../../packages/core/src/routing/card.mjs';
import { createTestWorkspace } from './workspace.mjs';
import { openStorage } from '../../packaging/core-local/adapter-slot.mjs';
import { ownedRuntimeFiles, runtimeLease } from '../../packaging/test/fixtures/installed-daemon-runtime.mjs';
import { diagnosticsKey, installCandidate, snapshotKey, withStdio } from '../../packaging/test/fixtures/local-host-wire-replay.mjs';

const owner = 'synthetic-owner';
const scope = { owner, namespace: 'personal\0' };
const title = 'Observing log';
const body = 'The west dome opens at dusk.\r\n' + ' '.repeat(8162) + 'The dome closed.';
const sha = text => createHash('sha256').update(text).digest('hex');
export async function seed(database, options) {
  return seedWithStorage(openStorage, database, options);
}

async function seedWithStorage(open, database, { query = "west dome", cards = [body, "The equipment is ready.", "The shutters are open."],
  titleText = title, sessionCards = false } = {}) {
  const runtime = await open(database);
  try {
    const { uow, memories, documentCards, raw, hashSessionKey } = runtime.storage;
    return await uow.run(owner, { pauseLock: true }, async tx => {
      const text = 'The telescope is in the ' + query + '.';
      const date = Date.UTC(2026, 11, 3, 2, 30);
      const session = { client: 'fixture', sessionId: sessionCards ? randomUUID() : 'observations' };
      const archive = async (messageId, content) => {
        const message = { id: messageId, content, role: 'user', occurredAtMs: date };
        const key = { ...session, scope, eventId: randomUUID(), payloadDigest: sha(content) };
        assert.equal((await raw.archive(tx, key, [message])).archived, 1);
        return message;
      };
      if (sessionCards) await archive('entry', text);
      const memory = await memories.insert(tx, scope, {
        text, textHash: 'sha256:' + sha(text), kind: 'fact', origin: 'explicit', confidence: 1,
        embedding: null, source: { kind: 'mcp', client: null, sessionId: null },
      }, [{ ...session, messageId: 'entry', role: 'user', excerpt: text, occurredAtMs: date }], date);
      for (const [index, cardBody] of cards.entries()) {
        const stored = { scope, title: titleText, body: cardBody, contentHash: sha(cardBody), date, stale: [], sentences: [] };
        if (sessionCards) {
          const message = await archive(String(index), cardBody);
          const { card } = await buildDocumentCard(message, { scope, client: session.client,
            canonicalSessionKey: hashSessionKey(scope, session.client, session.sessionId) });
          assert.ok(card);
          assert.equal((await documentCards.put(tx, scope, { ...stored, id: card.id, origin: 'router',
            sourceMessage: { ...session, messageId: message.id }, sourceMemories: [] })).status, 'inserted');
        } else {
          await documentCards.put(tx, scope, { ...stored, id: sha(String(index)), origin: 'manual', sourceMessage: null,
            sourceMemories: [{ id: memory.id, revision: memory.revision }] });
        }
      }
      return sessionCards ? { ...memory, session } : memory;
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
  const args = ['--db', database, '--owner', owner, ...(typeof enabled === 'string' ? [optIn[0], enabled] : enabled ? optIn : [])];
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
      if (enabled === 'session') {
        const runtime = await openStorage(database);
        try {
          const { uow, raw } = runtime.storage;
          const removed = await uow.run(owner, { pauseLock: true }, tx => raw.deleteConversation(tx, scope, memory.session));
          assert.ok(removed.rawDeleted > 0);
        } finally {
          await runtime.close();
        }
      } else {
        const forgotten = await call(request, 'forget_memory', { memoryId: memory.id, expectedRevision: memory.revision });
        assert.equal(forgotten.response.value.forgotten, true);
      }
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

// Run the installed modules with the same clock and store identity in each arm.
// Pass signed snapshot bytes through the handle slot so parity checks include them.
async function measuredRead(root, database, mode, count) {
  const load = path => import(pathToFileURL(join(root, path)));
  const [{ openSqliteAdapter }, { findCandidatesMethod }, { readContextMethod }, { fetchForAssembly },
    { fetchEvidenceMethod }, { callTool, compactBlockParts, formatBlock }, { localClock }] = await Promise.all([
    load('packages/adapter-sqlite/src/adapter.mjs'),
    load('packages/core/src/service/context-read-find.mjs'),
    load('packages/core/src/service/context-read.mjs'),
    load('packages/core/src/service/context-read-assembly-evidence.mjs'),
    load('packages/core/src/service/context-read-fetch.mjs'),
    load('packaging/core-local/wire-tools.mjs'),
    load('packaging/core-local/local-provider.mjs'),
  ]);
  const clock = { ...localClock, nowMs: () => 1_800_000_000_000, monotonicMs: () => 0 };
  const storage = await openSqliteAdapter(database, { capabilities: { contextRead: true, contextRawRead: true, documentCards: true },
    monotonicMs: clock.monotonicMs, now: clock.nowMs, legacyInspectPlacements: true });
  let findCalls = 0, statements = 0;
  const { findForAssembly, startAssemblyEmbedding } = findCandidatesMethod({ storage, clock });
  const readContext = readContextMethod({ storage, clock, fetch: fetchForAssembly(storage), counter: { count, compactBlockParts },
    format: formatBlock, startEmbedding: startAssemblyEmbedding, sessionLinkedCards: mode === 'session',
    find(...args) {
      findCalls++;
      return findForAssembly(...args);
    },
  });
  const service = { readContext, fetchEvidence: fetchEvidenceMethod(storage, clock, mode === 'session') };
  const handles = { issue: (_kind, token) => token };
  const original = DatabaseSync.prototype.prepare;
  try {
    DatabaseSync.prototype.prepare = function (...args) {
      statements++;
      return original.apply(this, args);
    };
    const response = await callTool(service, scope, handles, readTool, search, undefined, undefined, mode !== 'off');
    assert.equal(response.isError, false);
    const readCost = { findCalls, statements };
    const { items } = JSON.parse(response.content[0].text).value;
    const pages = [];
    for (const { ref } of items.filter(item => typeof item.ref === 'string')) {
      const page = await callTool(service, scope, handles, fetchTool, { ref }, undefined, undefined, mode !== 'off');
      assert.equal(page.isError, false);
      pages.push(page);
    }
    return { bytes: JSON.stringify({ response, pages }), readCost };
  } finally {
    DatabaseSync.prototype.prepare = original;
    await storage.close();
  }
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
    const baseInstall = install('base', baseOut, base), candidateInstall = install('candidate', candidateOut, candidate);
    const baseBin = baseInstall.bin, candidateBin = candidateInstall.bin;
    const { openStorage: openBaseStorage } = await import(pathToFileURL(join(baseInstall.root, 'packaging/core-local/adapter-slot.mjs')));
    const { SQLITE_PHYSICAL_VERSION, upgradeSqliteStore } = await import(pathToFileURL(
      join(candidateRoot, 'packages/adapter-sqlite/src/schema/upgrade.mjs')));
    const seedStores = async options => {
      const baseline = join(workspace.path, randomUUID() + '.sqlite');
      const candidate = join(workspace.path, randomUUID() + '.sqlite');
      const memory = await seedWithStorage(openBaseStorage, baseline, options);
      // Preserve the IDs and signing secrets that the byte comparisons cover.
      await copyFile(baseline, candidate);
      const db = new DatabaseSync(candidate, { readOnly: true });
      let version, storeId;
      try {
        ({ user_version: version } = db.prepare('PRAGMA user_version').get());
        ({ store_id: storeId } = db.prepare('SELECT store_id FROM cairn_store').get());
      } finally {
        db.close();
      }
      if (version < SQLITE_PHYSICAL_VERSION) {
        await upgradeSqliteStore({ path: candidate, backupDirectory: candidate + '-backup', expectedStoreId: storeId,
          quiescence: { admissionsClosed: true, writersStopped: true, readersDrained: true, oldHandlesClosed: true } });
      }
      return { baseline, candidate, memory };
    };
    const measure = async (pristine, root, mode) => {
      const database = join(workspace.path, randomUUID() + '.sqlite');
      await copyFile(pristine, database);
      return measuredRead(root, database, mode, count);
    };
    const costs = async ({ baseline, candidate: pristine }, label) => {
      const baseOff = await measure(baseline, baseInstall.root, 'off');
      const baseOn = await measure(baseline, baseInstall.root, 'on');
      const off = await measure(pristine, candidateInstall.root, 'off');
      const on = await measure(pristine, candidateInstall.root, 'on');
      const session = await measure(pristine, candidateInstall.root, 'session');
      assert.equal(off.bytes, baseOff.bytes, 'Flag-off reply, diagnostics and snapshot bytes');
      assert.equal(on.bytes, baseOn.bytes, 'Existing flag reply, diagnostics, snapshot and page bytes');
      assert.equal(session.readCost.findCalls - on.readCost.findCalls, 1, 'Exactly one additional find');
      console.log(JSON.stringify({ label, fixedClockWireParity: true, on: on.readCost, session: session.readCost }));
    };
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
      const stores = await seedStores({ cards, titleText });
      const run = async (pristine, bin, enabled) => {
        const database = join(workspace.path, randomUUID() + '.sqlite');
        await copyFile(pristine, database);
        return runWire(bin, workspace.path, database, stores.memory, cards, titleText, count, enabled);
      };
      const baseline = await run(stores.baseline, baseBin, false);
      const off = await run(stores.candidate, candidateBin, 'off');
      const on = await run(stores.candidate, candidateBin, true);
      assertRefs([baseline, off], on, refs);
      assert.deepEqual(off.list, baseline.list);
      assert.equal(off.mixedText, baseline.mixedText);
      assert.deepEqual(off.legacyWire, baseline.legacyWire);
      assert.deepEqual(on.legacyWire, baseline.legacyWire);
      console.log(JSON.stringify({ host: 'direct', label, baseline: baseline.metrics, off: off.metrics, on: on.metrics,
        wireParity: true, ...((label === 'three cards' || label === 'empty body') && { samples: on.samples, denial: on.denial }) }));
      await costs(stores, label);
    }
    for (const [label, cards, refs] of [
      ['session, no cards', [], 0],
      ['session, one card', [body], 1],
      ['session, two cards', [body, short], 2],
      ['session, three cards', [body, short, second], 2],
    ]) {
      const titleText = 'West dome';
      const stores = await seedStores({ cards, titleText, sessionCards: true });
      const { candidate: pristine, memory } = stores;
      await costs(stores, label);
      const onDatabase = join(workspace.path, randomUUID() + '.sqlite');
      await copyFile(pristine, onDatabase);
      const on = await runWire(candidateBin, workspace.path, onDatabase, memory, cards, titleText, count, true);
      const session = await runWire(candidateBin, workspace.path, pristine, memory, cards, titleText, count, 'session');
      assertRefs([on], session, refs);
      console.log(JSON.stringify({ host: 'direct', label, expectedRefs: refs, refs: session.metrics.cold.cardsWithRefs }));
    }
    if (process.platform === 'linux') {
      const cards = [body, short, second];
      const stores = await seedStores({ cards });
      await costs(stores, 'managed, three cards');
      const managed = async (pristine, built, output, enabled) => {
        const child = createTestWorkspace(null, { parent: workspace.path, prefix: 'managed-' });
        try {
          const active = await activeStore(child, built, output, async database => {
            await copyFile(pristine, database);
            return stores.memory;
          });
          const wire = await runWire(active.bin, child.path, active.database, active.memory, cards, title, count, enabled);
          assert.equal((await active.descriptors()).length, 1);
          return wire;
        } finally {
          await child.cleanup();
        }
      };
      const baseline = await managed(stores.baseline, base, baseOut, false);
      const off = await managed(stores.candidate, candidate, candidateOut, 'off');
      const on = await managed(stores.candidate, candidate, candidateOut, true);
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
