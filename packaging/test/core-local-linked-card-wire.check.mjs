import assert from 'node:assert/strict';
import crypto, { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { diagnosticsKey, installCandidate, snapshotKey, withStdio } from './fixtures/local-host-wire-replay.mjs';

const owner = 'fixture-owner';
const scope = { owner, namespace: 'personal\0' };
const query = 'west dome';
const now = 1_800_000_000_000;
const date = now - 60_000;
const sha = value => createHash('sha256').update(value).digest('hex');
const installedModule = (root, name) => pathToFileURL(join(root, 'packaging', 'core-local', name + '.mjs'));
const golden = new URL('./fixtures/linked-card-wire.json', import.meta.url);

// The store and server each run in an isolated test process. Fix the entropy
// for generated row IDs and continuation handles before loading runtime code.
function fixInputs() {
  let bytes = 0, ids = 0;
  Date.now = () => now;
  Object.defineProperty(performance, 'now', { value: () => 0 });
  crypto.randomBytes = size => Buffer.concat(Array.from({ length: Math.ceil(size / 32) }, () =>
    createHash('sha256').update(String(++bytes)).digest())).subarray(0, size);
  crypto.randomUUID = () => '00000000-0000-4000-8000-' + String(++ids).padStart(12, '0');
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: crypto.randomUUID });
  syncBuiltinESMExports();
}

async function seed(root, database, n) {
  const { openStorage } = await import(installedModule(root, 'adapter-slot'));
  await (await openStorage(database)).close();
  // SQLite creates its store ID and session hash key with randomblob().
  const db = new DatabaseSync(database);
  try {
    db.prepare('UPDATE cairn_store SET store_id = ?, session_hash_key = ?').run('01'.repeat(16), '02'.repeat(32));
    db.prepare('UPDATE cairn_inspect_identity SET cursor_secret = ?').run('03'.repeat(32));
  } finally {
    db.close();
  }
  const runtime = await openStorage(database);
  try {
    const { uow, memories, documentCards } = runtime.storage;
    await uow.run(owner, { pauseLock: true }, async tx => {
      const text = 'A telescope stands in the west dome.';
      const { id, revision } = await memories.insert(tx, scope, {
        text, textHash: 'sha256:' + sha(text), kind: 'fact', origin: 'explicit', confidence: 1, embedding: null,
        source: { kind: 'mcp', client: null, sessionId: null },
      }, [], date);
      const bodies = ['The shutters open at dusk.\nThe upper shelf holds a map.', 'A ladder leads to the roof.', 'The bell marks closing time.'];
      for (const [i, body] of bodies.slice(0, n).entries()) {
        assert.equal((await documentCards.put(tx, scope, {
          id: sha(String(i)), scope, date: date + i, title: 'West dome log', body, contentHash: sha(body), origin: 'manual',
          sourceMessage: null, sourceMemories: [{ id, revision }], sentences: [], stale: [], amendments: [],
        })).status, 'inserted');
      }
    });
  } finally {
    await runtime.close();
  }
}

async function serve(root, database, mode, wire, signed) {
  const { openLocalService, serveStdio } = await import(installedModule(root, 'host'));
  let warmup;
  const options = {
    owner, database, contextReadLinkedCards: mode,
    warmSchedule(work) {
      warmup = work;
      return () => { warmup = undefined; };
    },
  };
  const runtime = await openLocalService(options);
  // Keep the installed continuation handles on the wire and also record the
  // exact signed values they represent from the installed service.
  for (const name of ['readContext', 'fetchEvidence']) {
    const method = runtime.service[name];
    runtime.service[name] = async (...args) => {
      const result = await method(...args);
      if (typeof result.snapshot === 'string') appendFileSync(signed, result.snapshot + '\n');
      return result;
    };
  }
  const output = { write(line) { appendFileSync(wire, line); process.stdout.write(line); } };
  try {
    // Finish startup lexical preparation before accepting any wire requests.
    const work = warmup;
    assert.equal(typeof work, 'function', 'startup warm-up was scheduled');
    warmup = undefined;
    await work();
    assert.equal(warmup, undefined, 'startup warm-up finished for the fixture');
    await serveStdio(process.stdin, output, options, { shared: { runtime, async authorize() {} } });
  } finally {
    await runtime.close();
  }
}

async function exchange(request, mode, n) {
  async function call(name, args) {
    const { result, error } = await request('tools/call', { name, arguments: args });
    assert.equal(error, undefined);
    assert.equal(result.isError, false, result.content[0].text);
    return { value: JSON.parse(result.content[0].text).value, meta: result._meta };
  }
  const read = await call('read_memory_context', { query, types: ['memory', 'card'], intent: 'current', semantic: false });
  const snapshot = read.meta[snapshotKey];
  assert.match(snapshot, /^[A-Za-z0-9_-]{43}$/u);
  assert.ok(read.meta[diagnosticsKey].budget.used > 0);
  const refs = read.value.items.flatMap(item => typeof item.ref === 'string' ? [item.ref] : []);
  assert.equal(refs.length, mode === 'on' ? Math.min(2, n) : 0);
  assert.equal(read.value.omissions, mode === 'on' && n > 2 ? 'Some items were omitted.' : undefined);
  for (const ref of refs) {
    const { value } = await call('fetch_memory_candidate_evidence', { ref });
    assert.ok(value.page.text.length > 0);
  }
  const { value } = await call('fetch_memory_candidate_evidence', { snapshot });
  assert.equal(value.items.filter(item => item.type === 'card').length, mode === 'on' ? Math.min(2, n) : n);
}

const [action, ...args] = process.argv.slice(2);
if (action === '--serve') {
  fixInputs();
  await serve(...args);
} else {
  test('installed linked-card reads preserve the flag-off and on wire bytes', async t => {
    const { path } = createTestWorkspace(t, { prefix: 'wire-' });
    const output = join(path, 'out');
    const built = buildCoreLocalCandidate(output);
    const { root } = installCandidate(join(path, 'install'), join(output, built.archive.filename), built.package.name);
    const entry = fileURLToPath(import.meta.url);
    const actual = {};
    fixInputs();
    for (const [name, n] of [['noCards', 0], ['linked', 1], ['omission', 3]]) {
      const seeded = join(path, name + '.sqlite');
      await seed(root, seeded, n);
      actual[name] = {};
      for (const mode of ['off', 'on']) {
        const id = name + '-' + mode;
        const database = join(path, id + '.sqlite'), wire = join(path, id + '.wire'), signed = join(path, id + '.signed');
        copyFileSync(seeded, database);
        await withStdio(entry, ['--serve', root, database, mode, wire, signed], path, request => exchange(request, mode, n));
        const snapshots = readFileSync(signed, 'utf8');
        assert.equal(snapshots.trimEnd().split('\n').length, 2);
        actual[name][mode] = { wire: readFileSync(wire, 'utf8'), signedSnapshots: snapshots };
      }
    }
    const bytes = Buffer.from(JSON.stringify(actual, null, 2) + '\n');
    if (action === '--record' && args.length === 1) writeFileSync(args[0], bytes, { flag: 'wx' });
    else {
      const expected = readFileSync(golden);
      assert.ok(bytes.equals(expected), `Wire SHA-256 ${sha(bytes)}, expected ${sha(expected)}`);
    }
    t.diagnostic(`Wire SHA-256 ${sha(bytes)}`);
  });
}
