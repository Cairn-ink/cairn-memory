import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readDescriptor, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { installer, launch, legacyFixture, linux, operator, setup } from './local-cutover-fix-support.mjs';

// Between a verified (or paused) cutover and --confirm, the legacy store still
// serves. Commands that need the active store must say the upgrade is waiting,
// point to --confirm or --abort, and write nothing.
const pending = 'A local upgrade is waiting for confirmation. Run local-cutover --confirm to finish it, ' +
  'or local-cutover --abort to go back, then run this command again.';
const commands = [
  ['raw', 'list'],
  ['raw', 'list', '--client', 'claude'],
  ['raw', 'delete', 'synthetic-conversation', '--yes'],
  ['uninstall', '--local'],
  ['daemon', 'status', '--local'],
  ['daemon', 'stop', '--local'],
  ['pause'],
];

function tree(...roots) {
  const rows = [];
  const walk = path => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      rows.push([path, 'dir', stat.mode]);
      for (const name of readdirSync(path).sort()) walk(join(path, name));
    } else if (stat.isFile()) {
      rows.push([path, 'file', stat.mode, createHash('sha256').update(readFileSync(path)).digest('hex')]);
    } else rows.push([path, 'other', stat.mode]);
  };
  for (const root of roots) walk(root);
  return rows;
}

// The installation directory and the legacy store files. Fixture client call
// logs next to them record read-only detection and are not part of either.
const storeRoots = f => [f.root, ...['', '-wal', '-shm', '-journal'].map(suffix => f.database + suffix).filter(existsSync)];

function assertPending(f, args, roots) {
  const before = tree(...roots);
  const result = launch(f, installer, [...args, '--lang', 'en']);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 2, args.join(' ') + '\n' + output);
  assert.ok(output.replace(/\s+/gu, ' ').includes(pending), args.join(' ') + '\n' + output);
  assert.match(output, /^npx @cairn-ink\/memory local-cutover --confirm$/mu, args.join(' '));
  assert.match(output, /^npx @cairn-ink\/memory local-cutover --abort$/mu, args.join(' '));
  assert.doesNotMatch(output, /purge-config|cannot be read safely/u, args.join(' '));
  const after = tree(...roots), key = row => JSON.stringify(row);
  const changed = [...new Set([...before, ...after].map(row => row[0]))]
    .filter(path => key(before.find(row => row[0] === path)) !== key(after.find(row => row[0] === path)));
  assert.deepEqual(changed, [], args.join(' ') + ' wrote to the installation or store');
}

test('a verified cutover refuses active-store commands with the pending message and writes nothing', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  const verified = await readDescriptor(f.root, { allowV2: true });
  assert.equal(verified.migration.state, 'verified');
  const roots = storeRoots(f);
  for (const args of commands) assertPending(f, args, roots);
  assert.deepEqual(await readDescriptor(f.root, { allowV2: true }), verified);
});

test('a paused cutover refuses active-store commands with the pending message and writes nothing', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  // An interrupted prepare leaves the journal short of verified: the paused window.
  await withLocalLock(f.root, async () => {
    const descriptor = await readDescriptor(f.root, { allowV2: true });
    descriptor.migration.state = 'migrated';
    await writeDescriptor(f.root, descriptor);
  });
  assert.match(operator(f, ['status'], { code: 2 }), /Local cutover paused/u);
  const paused = await readDescriptor(f.root, { allowV2: true });
  const roots = storeRoots(f);
  for (const args of commands) assertPending(f, args, roots);
  assert.deepEqual(await readDescriptor(f.root, { allowV2: true }), paused);
});
