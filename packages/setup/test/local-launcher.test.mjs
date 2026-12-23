import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { captureTargetFor } from '../lib/local-cutover-journal.mjs';
import { executableFor } from '../lib/local-descriptor.mjs';
import { ensureLauncher, launcherPath, launcherSource } from '../lib/local-launcher.mjs';

const id = 'core-local-v1-' + 'a'.repeat(64);
const probe = 'console.log(JSON.stringify({ args: process.argv.slice(2), flags: process.execArgv, url: import.meta.url }));';
async function fixture(t) {
  const { path: root } = createTestWorkspace(t, { prefix: 'launcher-' });
  const script = launcherPath(root), file = join(root, 'installation.json');
  const cli = executableFor(root, id);
  const sourcePath = join(root, 'unopened.sqlite');
  const current = {
    version: 'cairn-local-installation-v2', state: 'installed', operation: null, engine: { id },
    database: { path: sourcePath }, ownerId: 'synthetic-owner', projectId: null,
    migration: { state: 'verified', targetEngineId: id, cutover: { sourcePath, attemptId: randomUUID(), aborting: false } },
  };
  const save = value => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  const run = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], { env: { HOME: root }, cwd: root,
      timeout: 10000, encoding: 'utf8' });
    assert.ifError(result.error);
    return { stdout: result.stdout, stderr: result.stderr, status: result.status };
  };
  save(current);
  const maintenance = join(root, '.cutover-' + randomUUID());
  mkdirSync(maintenance, { mode: 0o700 });
  assert.equal(await ensureLauncher(root, maintenance), 'written');
  assert.equal(lstatSync(script).mode & 0o777, 0o600);
  assert.equal(await ensureLauncher(root, maintenance), 'current');
  assert.equal(readFileSync(script, 'utf8'), launcherSource);
  mkdirSync(dirname(cli), { recursive: true, mode: 0o700 });
  return { root, file, cli, current, save, run, maintenance };
}

test('standalone launcher routes to the current CLI and preserves explicit arguments', async t => {
  const { root, current, save, run } = await fixture(t);
  for (const [suffix, path, projectId] of [['', 'data/memory.sqlite', null], ['-r2', 'other directory/test.sqlite', 'scope'],
    ['-r12', '專案/記憶 #1.sqlite', null]]) {
    current.engine.id = current.migration.targetEngineId = id + suffix;
    const source = current.database.path = join(root, path);
    const attempt = randomUUID();
    Object.assign(current.migration.cutover, { sourcePath: source, attemptId: attempt });
    current.projectId = projectId;
    save(current);
    const entry = executableFor(root, current.engine.id);
    mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
    writeFileSync(entry, probe);
    const explicit = ['--db', '/custom file', '--owner', 'other', '--context-read-linked-cards', 'session'];
    for (const args of [[], explicit, ['--help']]) {
      const result = run(...args);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.deepEqual(JSON.parse(result.stdout), { flags: [], url: pathToFileURL(entry).href,
        args: args.length ? args : ['--db', captureTargetFor(source, attempt), '--owner', current.ownerId,
          ...(projectId === null ? [] : ['--project', projectId])] });
    }
  }
});

test('launcher refusals are path-free and leave the MCP channel empty', async t => {
  const { root, file, cli, current, save, run } = await fixture(t);
  const refuse = code => assert.deepEqual(run(), { stdout: '', stderr: code + '\n', status: 1 });
  const unsafe = () => refuse('cairn_local_launcher_unsafe');
  const missing = () => refuse('cairn_local_engine_missing');
  missing();
  writeFileSync(cli + '.real', probe);
  symlinkSync(cli + '.real', cli);
  missing();
  renameSync(cli + '.real', cli);
  for (const patch of [{ version: 'cairn-local-installation-v1' }, { state: 'uninstalled' }, { operation: {} },
    { engine: { id: id + '-r2' } }, { engine: { id: '../foreign' }, migration: { ...current.migration, targetEngineId: '../foreign' } },
    { migration: { ...current.migration, state: 'staged' } }, { migration: null },
    ...[{ aborting: true }, { reclaiming: true }].map(change => ({ migration: { ...current.migration,
      cutover: { ...current.migration.cutover, ...change } } }))]) {
    save({ ...current, ...patch });
    refuse('cairn_local_not_active');
  }
  save(current);
  chmodSync(root, 0o755); unsafe(); chmodSync(root, 0o700);
  chmodSync(file, 0o644); unsafe(); chmodSync(file, 0o600);
  writeFileSync(file, '{'); unsafe();
  writeFileSync(file, JSON.stringify(current).padEnd(65537)); unsafe();
  save(current);
  renameSync(file, file + '.real'); symlinkSync(file + '.real', file); unsafe();
});

test('launcher ownership survives chmod but never authorizes a replacement or symlink', async t => {
  const { root, maintenance } = await fixture(t);
  const script = launcherPath(root);
  chmodSync(script, 0o700);
  assert.equal(await ensureLauncher(root, maintenance), 'written');
  assert.equal(lstatSync(script).mode & 0o777, 0o600);
  renameSync(script, script + '.owned');
  writeFileSync(script, '// foreign', { mode: 0o600 });
  const { removeLauncher } = await import('../lib/local-launcher.mjs');
  for (const kind of ['replacement', 'symlink']) {
    if (kind === 'symlink') {
      renameSync(script, script + '.foreign');
      symlinkSync(script + '.foreign', script);
    }
    await assert.rejects(ensureLauncher(root, maintenance));
    await assert.rejects(removeLauncher(root, maintenance));
    assert.equal(readFileSync(script, 'utf8'), '// foreign');
  }
});
