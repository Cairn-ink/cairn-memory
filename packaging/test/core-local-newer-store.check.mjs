import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runtimeDirectory } from '../../adapters/mcp/local-daemon-state.mjs';
import { SQLITE_APPLICATION_ID } from '../../packages/adapter-sqlite/src/schema/layout.mjs';
import { openStorage } from '../../packages/adapter-sqlite/src/schema/open.mjs';
import { claude, confirm, launch, legacyFixture, linux, makeCapturePayload, operator, prepare, readJSON, tool }
  from '../../packages/setup/test/local-cutover-fix-support.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { serveStdio } from '../core-local/host.mjs';

const find = tool('find_memory_candidates', { query: 'synthetic', types: ['memory'], intent: 'current' });

function storeBytes(path) {
  return { main: readFileSync(path), wal: existsSync(path + '-wal') ? readFileSync(path + '-wal') : undefined };
}

function newer(path, mode) {
  const db = new DatabaseSync(path);
  let keepOpen = false;
  try {
    assert.equal(db.prepare('PRAGMA journal_mode = ' + mode).get().journal_mode, mode.toLowerCase());
    if (mode === 'WAL') db.exec('PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA user_version = 12; CREATE TABLE future_layout (id INTEGER PRIMARY KEY)');
    if (mode === 'WAL') {
      const before = storeBytes(path);
      assert.equal(before.main.readUInt32BE(60), 11, 'the newer version is only in the WAL');
      assert.ok(before.wal?.length > 32);
      keepOpen = true;
      return { before, close: () => db.close() };
    }
  } finally { if (!keepOpen) db.close(); }
  return { before: storeBytes(path) };
}

function assertUpdateReply(reply) {
  assert.equal(reply.result?.isError, true, JSON.stringify(reply));
  assert.match(reply.result.content[0].text, /setup --local/u);
}

const entry = fileURLToPath(new URL('../core-local/cli.mjs', import.meta.url));

for (const mode of ['DELETE', 'WAL']) {
  test(`the engine and standalone MCP refuse a newer ${mode} store without writing store bytes`, async t => {
    const { path } = createTestWorkspace(t);
    const database = join(path, 'store.sqlite');
    await (await openStorage(database)).close();
    const { before, close } = newer(database, mode);
    try {
      const result = launch({ parent: path, env: {} }, entry, ['--db', database, '--owner', 'synthetic'], { input: find });
      assert.equal(result.status, 0, result.stderr);
      assertUpdateReply(JSON.parse(result.stdout));
      await assert.rejects(openStorage(database), { code: 'store_newer_than_runtime' });
      assert.deepEqual(storeBytes(database), before);
    } finally { close?.(); }
  });
}

for (const kind of ['missing', 'malformed']) {
  test(`a newer header with ${kind} identity metadata receives the ordinary storage error`, async t => {
    const { path } = createTestWorkspace(t);
    const database = join(path, 'store.sqlite');
    const db = new DatabaseSync(database);
    try {
      db.exec(`PRAGMA application_id = ${SQLITE_APPLICATION_ID}; PRAGMA user_version = 12`);
      if (kind === 'malformed') db.exec(`
        CREATE TABLE cairn_store (singleton INTEGER PRIMARY KEY, store_id TEXT, session_hash_key TEXT);
        INSERT INTO cairn_store VALUES (1, 'synthetic', 'invalid')
      `);
    } finally { db.close(); }
    const before = storeBytes(database);

    await assert.rejects(openStorage(database), { code: 'storage_error' });
    const result = launch({ parent: path, env: {} }, entry, ['--db', database, '--owner', 'synthetic'], { input: find });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).error?.code, -32603, result.stdout);
    assert.deepEqual(storeBytes(database), before);
  });
}

test('the MCP update reply survives a rejected log write', async t => {
  const { path } = createTestWorkspace(t);
  const database = join(path, 'store.sqlite');
  await (await openStorage(database)).close();
  const { before } = newer(database, 'DELETE');
  const replies = [];
  let writes = 0;
  await serveStdio(Readable.from([find]), { write: line => replies.push(JSON.parse(line)) },
    { database, owner: 'synthetic' }, { async onNewerStore() {
      writes++;
      throw new Error('synthetic log I/O failure');
    } });
  assert.equal(writes, 1);
  assert.equal(replies.length, 1);
  assertUpdateReply(replies[0]);
  assert.deepEqual(storeBytes(database), before);
});

async function installed(t, { capture = false, bound = true } = {}) {
  let snapshot;
  t.after(() => snapshot?.close?.());
  const f = await legacyFixture(t, { capture });
  operator(f, prepare);
  operator(f, confirm);
  const { command: node, args: [entry, ...args] } = claude(f);
  const target = args[1];
  if (!bound) {
    const db = new DatabaseSync(target);
    try { db.exec("UPDATE cairn_migration SET migration_id = 'different-migration'"); }
    finally { db.close(); }
  }
  snapshot = newer(target, 'WAL');
  return { ...f, node, entry, args, target, before: snapshot.before };
}

async function managedLog(f) {
  const { path } = await runtimeDirectory();
  const { dev, ino } = statSync(f.target, { bigint: true });
  const ready = readdirSync(path).filter(name => /^d-[a-f0-9]{32}\.json$/u.test(name)).find(name => {
    const { identity } = readJSON(join(path, name));
    return identity.store.dev === String(dev) && identity.store.ino === String(ino);
  });
  assert.ok(ready);
  return join(path, basename(ready, '.json') + '.log');
}

test('managed MCP returns the newer-store diagnostic and the daemon records its code', linux, async t => {
  const f = await installed(t);
  const result = launch(f, f.entry, f.args, { node: f.node, input: find });
  assert.equal(result.status, 0, result.stderr);
  assertUpdateReply(JSON.parse(result.stdout));
  const log = await managedLog(f);
  for (let attempt = 0; attempt < 20; attempt++) {
    if (readFileSync(log, 'utf8').split('\n').includes('store_newer_than_runtime')) break;
    await delay(50);
  }
  assert.deepEqual(storeBytes(f.target), f.before);
  assert.ok(readFileSync(log, 'utf8').split('\n').includes('store_newer_than_runtime'));
});

test('installed MCP returns the update even when the daemon log path refuses writes', linux, async t => {
  const f = await installed(t);
  const ping = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
  const started = launch(f, f.entry, f.args, { node: f.node, input: ping });
  assert.equal(started.status, 0, started.stderr);
  assert.deepEqual(JSON.parse(started.stdout).result, {});
  const log = await managedLog(f);
  const saved = log + '.saved';
  renameSync(log, saved);
  mkdirSync(log, { mode: 0o700 });
  try {
    const result = launch(f, f.entry, f.args, { node: f.node, input: find });
    assert.equal(result.status, 0, result.stderr);
    assertUpdateReply(JSON.parse(result.stdout));
    assert.deepEqual(storeBytes(f.target), f.before);
  } finally {
    rmdirSync(log);
    renameSync(saved, log);
  }
});

function launchCapture(f) {
  const payload = makeCapturePayload(f, 'synthetic-session', 'SessionStart');
  const capture = join(dirname(f.entry), 'capture-cli.mjs');
  const { migration: { cutover } } = readJSON(join(f.root, 'installation.json'));
  const { generation } = readJSON(join(f.root, '.cutover-' + cutover.id, 'capture-claude.json'));
  const hooks = join(f.root, 'capture', 'claude', 'core-' + generation);
  return launch(f, capture, ['hook', '--installation', hooks,
    '--event', 'SessionStart'], { input: payload, env: { NODE_NO_WARNINGS: '1' } });
}

test('the capture CLI writes one stderr diagnostic for a newer store', linux, async t => {
  const f = await installed(t, { capture: true });
  const result = launchCapture(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.deepEqual(storeBytes(f.target), f.before);
  assert.deepEqual(result.stderr.trim().split('\n'), ['store_newer_than_runtime: Run npx @cairn-ink/memory@latest setup --local to update.']);
});

test('the capture CLI stays quiet when a newer store has a different migration binding', linux, async t => {
  const f = await installed(t, { capture: true, bound: false });
  const result = launchCapture(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.deepEqual(storeBytes(f.target), f.before);
});
