import assert from 'node:assert/strict';
import { chmod, lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { runLocalCutover } from '../lib/local-cutover.mjs';
import { readDescriptor } from '../lib/local-descriptor.mjs';
import { installEngine, readBundledCoreLocal } from '../lib/local-engine.mjs';
import { legacyFixture, linux, operator, prepare } from './local-cutover-fix-support.mjs';

async function interruptedCutover(t, checkpoint) {
  const f = await legacyFixture(t, { capture: true });
  const descriptorPath = join(f.root, 'installation.json');
  const settingsPath = join(f.root, 'capture-settings.json');
  const capturePath = join(f.root, 'capture', 'claude', 'installation.json');
  const nativePath = join(f.home, '.claude', 'settings.json');
  const { engine, node } = await readDescriptor(f.root);
  await writeFile(settingsPath, JSON.stringify({
    version: 1, clients: { claude: { enabled: true, noticed: true, engineId: engine.id, node } },
  }), { mode: 0o600 });
  const original = await readFile(descriptorPath);
  const stopped = 'test_interrupted_' + checkpoint;
  const options = { root: f.root, env: f.env, manifest: await readBundledCoreLocal() };
  await assert.rejects(runLocalCutover({
    ...options,
    onCheckpoint(state) { if (state === checkpoint) throw Object.assign(new Error(stopped), { code: stopped }); },
    async stageCandidate({ descriptor }) {
      await installEngine({ root: f.root, engineId: options.manifest.engineId, node: descriptor.node,
        references: [], candidate: true, env: f.env });
    },
  }), { params: { code: stopped } });
  const { migration } = await readDescriptor(f.root, { allowV2: true });
  const maintenance = join(f.root, '.cutover-' + migration.cutover.id, 'maintenance.json');
  return { f, original, migration, maintenance, descriptorPath, settingsPath, capturePath, nativePath };
}

test('staged resume with an unsafe source makes no progress and abort still restores v1', linux, async t => {
  const { f, original, migration, maintenance, descriptorPath, settingsPath, capturePath, nativePath } =
    await interruptedCutover(t, 'staged');
  assert.equal(migration.state, 'staged');
  const watched = [descriptorPath, settingsPath, capturePath, nativePath];
  const before = await Promise.all(watched.map(path => readFile(path)));
  const source = await readFile(f.database);
  await chmod(f.database, 0o644);

  assert.match(operator(f, prepare, { code: 2 }), /Local cutover paused/u);
  await assert.rejects(lstat(maintenance), { code: 'ENOENT' });
  assert.deepEqual(await Promise.all(watched.map(path => readFile(path))), before);

  assert.match(operator(f, ['local-cutover', '--abort']), /Local cutover aborted/u);
  assert.deepEqual(await readFile(descriptorPath), original);
  assert.deepEqual(await Promise.all(watched.slice(1).map(path => readFile(path))), before.slice(1));
  await assert.rejects(lstat(maintenance), { code: 'ENOENT' });
  assert.deepEqual(await readFile(f.database), source);
  assert.equal((await lstat(f.database)).mode & 0o777, 0o644);
});

test('paused recovery refuses an unsafe source before updating the journal', linux, async t => {
  const { f, migration, maintenance, descriptorPath, settingsPath, capturePath, nativePath } =
    await interruptedCutover(t, 'quiesced');
  assert.equal(migration.state, 'paused-recovery');
  assert.equal(migration.resumeFrom, 'quiesced');
  const watched = [descriptorPath, settingsPath, capturePath, nativePath, maintenance];
  const before = await Promise.all(watched.map(path => readFile(path)));
  await chmod(f.database, 0o644);
  assert.match(operator(f, prepare, { code: 2 }), /Local cutover paused/u);
  assert.deepEqual(await Promise.all(watched.map(path => readFile(path))), before);
});
