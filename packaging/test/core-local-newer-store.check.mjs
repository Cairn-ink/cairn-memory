import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runtimeDirectory } from '../../adapters/mcp/local-daemon-state.mjs';
import { openStorage } from '../../packages/adapter-sqlite/src/schema/open.mjs';
import { claude, confirm, launch, legacyFixture, linux, makeCapturePayload, operator, prepare, readJSON, tool }
  from '../../packages/setup/test/local-cutover-fix-support.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';

const find = tool('find_memory_candidates', { query: 'synthetic', types: ['memory'], intent: 'current' });

function newer(path) {
  const db = new DatabaseSync(path);
  try { db.exec('PRAGMA user_version = 12'); }
  finally { db.close(); }
  return readFileSync(path);
}

function assertUpdateReply(result) {
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout);
  assert.equal(reply.result?.isError, true, result.stdout);
  assert.match(reply.result.content[0].text, /setup --local/u);
}

test('the engine and standalone MCP refuse a newer store with an update diagnostic', async t => {
  const { path } = createTestWorkspace(t);
  const database = join(path, 'store.sqlite');
  await (await openStorage(database)).close();
  const before = newer(database);
  const entry = fileURLToPath(new URL('../core-local/cli.mjs', import.meta.url));
  try {
    assertUpdateReply(launch({ parent: path, env: {} }, entry, ['--db', database, '--owner', 'synthetic'], { input: find }));
    await assert.rejects(openStorage(database), { code: 'store_newer_than_runtime' });
  } finally { assert.deepEqual(readFileSync(database), before); }
});

async function installed(t, capture = false) {
  const f = await legacyFixture(t, { capture });
  operator(f, prepare);
  operator(f, confirm);
  const { command: node, args: [entry, ...args] } = claude(f);
  const target = args[1];
  const before = newer(target);
  return { ...f, node, entry, args, target, before };
}

test('managed MCP returns the newer-store diagnostic and the daemon records its code', linux, async t => {
  const f = await installed(t);
  const result = launch(f, f.entry, f.args, { node: f.node, input: find });
  const { path } = await runtimeDirectory();
  const { dev, ino } = statSync(f.target, { bigint: true });
  const ready = readdirSync(path).filter(name => /^d-[a-f0-9]{32}\.json$/u.test(name)).find(name => {
    const { identity } = readJSON(join(path, name));
    return identity.store.dev === String(dev) && identity.store.ino === String(ino);
  });
  assert.ok(ready, result.stdout + result.stderr);
  const log = join(path, basename(ready, '.json') + '.log');
  for (let attempt = 0; attempt < 20; attempt++) {
    if (readFileSync(log, 'utf8').split('\n').includes('store_newer_than_runtime')) break;
    await delay(50);
  }
  assert.deepEqual(readFileSync(f.target), f.before);
  assertUpdateReply(result);
  assert.ok(readFileSync(log, 'utf8').split('\n').includes('store_newer_than_runtime'));
});

test('the capture CLI writes one stderr diagnostic for a newer store', linux, async t => {
  const f = await installed(t, true);
  const payload = makeCapturePayload(f, 'synthetic-session', 'SessionStart');
  const capture = join(dirname(f.entry), 'capture-cli.mjs');
  const { migration: { cutover } } = readJSON(join(f.root, 'installation.json'));
  const { generation } = readJSON(join(f.root, '.cutover-' + cutover.id, 'capture-claude.json'));
  const hooks = join(f.root, 'capture', 'claude', 'core-' + generation);
  const result = launch(f, capture, ['hook', '--installation', hooks,
    '--event', 'SessionStart'], { input: payload, env: { NODE_NO_WARNINGS: '1' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.deepEqual(readFileSync(f.target), f.before);
  assert.deepEqual(result.stderr.trim().split('\n'), ['store_newer_than_runtime: Run setup --local to update.']);
});
