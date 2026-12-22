import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTargetFor, targetFor } from '../lib/local-cutover-journal.mjs';
import { backupFor, maintenanceFor } from '../lib/local-cutover-reclaim.mjs';
import { beginActivation, readActivation } from '../lib/local-cutover-retirement.mjs';
import { runLocalCutover } from '../lib/local-cutover.mjs';
import { readDescriptor, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { readBundledCoreLocal } from '../lib/local-engine.mjs';
import { confirm, installer, launch, legacyFixture, linux, operator, setup } from './local-cutover-fix-support.mjs';

const verified = 'Local cutover verified. Confirm to switch clients and remove the legacy store and migration backup.';
const paused = 'Local cutover paused. Close local Cairn sessions, then retry.';
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const setupBanner = `Cairn.ink Memory setup ${version}\n`;
const reprepare = {
  en: 'The waiting local upgrade was prepared by an older version of Cairn. Preparing it again with this version.',
  zh: '等待確認的本機升級是用舊版 Cairn 準備的，現在用這一版重新準備。',
};
const staleRefusal = {
  en: 'The waiting local upgrade was prepared by an older version of Cairn. Run npx @cairn-ink/memory@latest setup --local to prepare it again.',
  zh: '等待確認的本機升級是用舊版 Cairn 準備的。請執行 npx @cairn-ink/memory@latest setup --local 重新準備。',
};
const sidecars = path => ['', '-wal', '-shm', '-journal'].map(suffix => path + suffix);
const read = f => readDescriptor(f.root, { allowV2: true });

function snapshot(...paths) {
  const rows = [];
  function walk(path) {
    if (!existsSync(path)) { rows.push([path, 'absent']); return; }
    const stat = lstatSync(path);
    rows.push([path, stat.mode, stat.ino, stat.isDirectory() ? null : stat.isSymbolicLink() ? readlinkSync(path)
      : createHash('sha256').update(readFileSync(path)).digest('hex')]);
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name));
  }
  for (const path of paths) walk(path);
  return rows;
}

async function markStale(f, state = 'verified') {
  return withLocalLock(f.root, async () => {
    const descriptor = await read(f);
    const stale = 'core-local-v1-' + 'b'.repeat(64);
    assert.notEqual(descriptor.migration.targetEngineId, stale);
    descriptor.migration.targetEngineId = stale;
    descriptor.migration.state = state;
    if (state === 'paused-recovery') descriptor.migration.resumeFrom = 'migrated';
    await writeDescriptor(f.root, descriptor);
    return descriptor.migration.cutover;
  });
}

function run(f, args, lang = 'en') {
  const { status, stdout, stderr } = launch(f, installer, [...args, '--lang', lang], { env: { NODE_NO_WARNINGS: '1' } });
  return { status, stdout, stderr, lines: stdout.trimEnd().split('\n'), output: stdout + stderr };
}

async function interruptConfirm(f, point) {
  const context = {
    inspection: f.inspection,
    runClaude: args => spawnSync(join(f.env.PATH, 'claude'), args, { env: f.env, encoding: 'utf8' }),
    write: Object.assign(() => {}, { literal() {} }),
    t: key => key,
  };
  await assert.rejects(runLocalCutover({ root: f.root, manifest: await readBundledCoreLocal(),
    action: 'confirm-activation', env: f.env, context,
    onCheckpoint(state) { if (state === point) throw Object.assign(new Error(point), { code: point }); },
  }), { params: { code: point } });
}

async function assertReprepared(f, old, lang = 'en') {
  const legacyPaths = [...sidecars(f.database), join(f.home, '.claude.json')];
  const before = snapshot(...legacyPaths);
  const oldBackup = backupFor(maintenanceFor(f.root, old.id), old.attemptId);
  assert.equal(existsSync(old.targetPath), true);
  assert.equal(existsSync(oldBackup), true);

  const { status, lines, output } = run(f, setup, lang);
  assert.equal(status, 0, output);
  assert.equal(lines.filter(line => line === reprepare[lang]).length, 1, output);
  assert.ok(lines.indexOf(reprepare[lang]) < lines.indexOf(verified), output);
  const { migration } = await read(f);
  assert.equal(migration.state, 'verified');
  assert.equal(migration.targetEngineId, (await readBundledCoreLocal()).engineId);
  assert.notEqual(migration.cutover.attemptId, old.attemptId);
  assert.equal(existsSync(migration.cutover.targetPath), true);
  assert.equal(await readActivation(maintenanceFor(f.root, migration.cutover.id), migration.cutover), null);
  assert.equal(existsSync(captureTargetFor(f.database, migration.cutover.attemptId)), false);
  for (const path of [...sidecars(old.targetPath), oldBackup]) assert.equal(existsSync(path), false, path);
  assert.deepEqual(snapshot(...legacyPaths), before);
}

test('plain setup re-prepares a verified stale target and leaves it unconfirmed', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  const old = await markStale(f);
  const paths = [f.root, ...sidecars(old.targetPath), ...sidecars(f.database)];
  const before = snapshot(...paths);
  for (const flags of [['--dry-run'], ['--client', 'claude'], ['--no-capture']]) {
    const { status, lines, output } = run(f, [...setup, ...flags]);
    assert.equal(status, 0, output);
    assert.ok(lines.includes(verified), output);
    if (flags.includes('--no-capture')) {
      const settings = join(f.root, 'capture-settings.json');
      const { clients } = JSON.parse(readFileSync(settings, 'utf8'));
      assert.equal(clients.claude.enabled, false);
      assert.equal(clients.codex.enabled, false);
      const other = ([path]) => path !== settings;
      assert.deepEqual(snapshot(...paths).filter(other), before.filter(other));
    } else assert.deepEqual(snapshot(...paths), before);
  }
  await assertReprepared(f, old);
});

test('plain setup re-prepares an interrupted stale target and leaves it unconfirmed', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  await assertReprepared(f, await markStale(f, 'migrated'), 'zh');
  await assertReprepared(f, await markStale(f, 'paused-recovery'));
});

test('confirm refuses a verified stale target with specific guidance and leaves its files unchanged', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  const old = await markStale(f);
  const orphan = targetFor(f.database, randomUUID()) + '-wal';
  writeFileSync(orphan, 'synthetic orphan\n', { mode: 0o600, flag: 'wx' });
  const paths = [f.root, join(f.home, '.claude.json'), ...sidecars(old.targetPath), ...sidecars(f.database)];
  const before = snapshot(...paths);
  for (const lang of ['en', 'zh']) {
    const { status, lines, output } = run(f, confirm, lang);
    assert.equal(status, 2, output);
    assert.equal(existsSync(orphan), true, 'stale confirm reclaimed the orphan');
    assert.deepEqual(snapshot(...paths), before);
    assert.ok(lines.includes(staleRefusal[lang]), output);
  }
  assert.match(operator(f, ['local-cutover', '--abort']), /Local cutover aborted/u);
  assert.equal(existsSync(orphan), false, 'abort should reclaim the orphan');
  assert.equal((await read(f)).migration, undefined);
});

test('a stale candidate during sealed activation keeps the existing pause output', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  await interruptConfirm(f, 'activation-legacy-sealed');
  const old = await markStale(f);
  const maintenance = maintenanceFor(f.root, old.id);
  const receipt = await readActivation(maintenance, old);
  assert.equal(receipt.phase, 'sealed');
  for (const [args, outputPrefix] of [[confirm, ''], [setup, setupBanner]]) {
    const { status, stdout, stderr, output } = run(f, args);
    assert.equal(status, 2, output);
    assert.equal(stdout, outputPrefix + paused + '\n');
    assert.equal(stderr, '');
  }
  assert.deepEqual(await readActivation(maintenance, old), receipt);
});

test('a stale candidate with a published target and a lost receipt keeps the existing pause output', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  await interruptConfirm(f, 'activation-target-published');
  const old = await markStale(f);
  const maintenance = maintenanceFor(f.root, old.id);
  const target = captureTargetFor(f.database, old.attemptId);
  assert.equal(existsSync(target), true);
  assert.equal((await readActivation(maintenance, old)).phase, 'staging');
  unlinkSync(join(maintenance, 'activation.json'));
  assert.equal(await readActivation(maintenance, old), null);

  const { status, stdout, stderr, output } = run(f, confirm);
  assert.equal(status, 2, output);
  assert.equal(stdout, paused + '\n');
  assert.equal(stderr, '');
  assert.equal(existsSync(target), true);
});

test('a stale target is eligible for re-preparation only without an activation receipt', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  const old = await markStale(f);
  const maintenance = maintenanceFor(f.root, old.id);
  const receipt = await beginActivation(maintenance, old);
  const before = await read(f);
  const { status, lines, output } = run(f, setup);
  assert.equal(status, 2, output);
  assert.ok(!lines.includes(reprepare.en), output);
  assert.deepEqual(await read(f), before);
  assert.deepEqual({ ...await readActivation(maintenance, old) }, receipt);

  // Return the synthetic journal to the pre-confirm state to exercise both sides of the guard.
  unlinkSync(join(maintenance, 'activation.json'));
  await assertReprepared(f, old);
});

test('plain setup keeps a matching verified target and re-prepares only after the engine ID differs', linux, async t => {
  const f = await legacyFixture(t);
  const initial = operator(f, setup);
  assert.match(initial, /Local cutover verified/u);
  const before = await read(f);
  assert.equal(before.migration.targetEngineId, (await readBundledCoreLocal()).engineId);
  const { status, lines, output } = run(f, setup);
  assert.equal(status, 0, output);
  assert.deepEqual(lines, initial.trimEnd().split('\n'));
  assert.deepEqual(await read(f), before);
  await assertReprepared(f, await markStale(f));
});
