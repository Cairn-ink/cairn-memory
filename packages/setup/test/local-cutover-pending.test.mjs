import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTargetFor } from '../lib/local-cutover-journal.mjs';
import { readDescriptor, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { confirm, installer, launch, legacyFixture, linux, operator, setup } from './local-cutover-fix-support.mjs';

// Between a verified (or interrupted) cutover and --confirm, the legacy store
// still serves. Commands that need the active store must say the upgrade is
// waiting, point to the commands that move it on, and write nothing.
const pending = 'A local upgrade is waiting for confirmation. Run local-cutover --confirm to finish it, ' +
  'or local-cutover --abort to go back, then run this command again.';
const interrupted = 'A local upgrade was interrupted. Run setup --local to continue it, ' +
  'or local-cutover --abort to go back, then run this command again.';
const flat = text => text.replace(/\s+/gu, ' ');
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
    if (!existsSync(path)) { rows.push([path, 'absent']); return; }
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

// The installation directory, the legacy store and the staged target, with
// their SQLite sidecars (absent ones too, so a newly created sidecar shows).
// Fixture client call logs next to them record read-only detection.
const sidecars = path => ['', '-wal', '-shm', '-journal'].map(suffix => path + suffix);
const storeRoots = (f, descriptor) => [f.root, ...sidecars(f.database), ...sidecars(descriptor.migration.cutover.targetPath)];

// Records every write-mode open, mkdir, rename or rm under the installation
// root in the installer process, including a lock created and removed before
// exit, which a before/after snapshot cannot see.
const tracer = `import fs, { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const root = process.env.PENDING_TRACE_ROOT, log = process.env.PENDING_TRACE_LOG;
const under = path => typeof path === 'string' && (path === root || path.startsWith(root + '/'));
const note = (name, path) => { if (under(path)) appendFileSync(log, name + ' ' + path + '\\n'); };
const writing = flags => typeof flags === 'number' ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0
  : /[wa+]/u.test(flags ?? 'r');
for (const [host, names] of [[fs.promises, ['open', 'writeFile', 'mkdir', 'rename', 'rm', 'unlink']],
  [fs, ['openSync', 'writeFileSync', 'mkdirSync', 'renameSync', 'rmSync', 'unlinkSync']]]) {
  for (const name of names) {
    const original = host[name];
    host[name] = function (path, flags, ...rest) {
      if (!/^open/u.test(name) || writing(flags)) note(name, path);
      if (/^rename/u.test(name)) note(name, flags);
      return original.call(this, path, flags, ...rest);
    };
  }
}
syncBuiltinESMExports();
`;

// Simulates a prepare that reaches verified while the command waits for the
// lock: the first .setup.lock open swaps in the verified descriptor bytes.
const racer = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const lock = process.env.PENDING_RACE_LOCK, descriptor = process.env.PENDING_RACE_DESCRIPTOR;
// Without bytes, the descriptor is removed instead (a concurrent purge).
const bytes = process.env.PENDING_RACE_BYTES ? fs.readFileSync(process.env.PENDING_RACE_BYTES) : null;
const original = fs.promises.open;
let swapped = false;
fs.promises.open = function (path, ...rest) {
  if (!swapped && path === lock) {
    swapped = true;
    if (bytes) fs.writeFileSync(descriptor, bytes, { mode: 0o600 }); else fs.unlinkSync(descriptor);
  }
  return original.call(this, path, ...rest);
};
syncBuiltinESMExports();
`;

function run(f, args) {
  const preload = join(f.parent, 'pending-write-trace.mjs'), log = join(f.parent, 'pending-write-trace.log');
  if (!existsSync(preload)) writeFileSync(preload, tracer, { mode: 0o600 });
  writeFileSync(log, '', { mode: 0o600 });
  const result = launch(f, installer, [...args, '--lang', 'en'], { preload,
    env: { PENDING_TRACE_ROOT: f.root, PENDING_TRACE_LOG: log } });
  return { status: result.status, output: result.stdout + result.stderr, writes: readFileSync(log, 'utf8') };
}

function assertPending(f, args, roots, { text = pending, next = 'npx @cairn-ink/memory local-cutover --confirm' } = {}) {
  const before = tree(...roots);
  const { status, output, writes } = run(f, args);
  assert.equal(writes, '', args.join(' ') + ' wrote under the installation root');
  assert.equal(status, 2, args.join(' ') + '\n' + output);
  assert.ok(flat(output).includes(text), args.join(' ') + '\n' + output);
  assert.ok(output.split('\n').includes(next), args.join(' ') + '\n' + output);
  assert.match(output, /^npx @cairn-ink\/memory local-cutover --abort$/mu, args.join(' '));
  assert.doesNotMatch(output, /purge-config|cannot be read safely|memories are still on this computer/u, args.join(' '));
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
  const roots = storeRoots(f, verified);
  for (const args of commands) assertPending(f, args, roots);
  assert.deepEqual(await readDescriptor(f.root, { allowV2: true }), verified);
});

test('an interrupted prepare refuses active-store commands with the resume message and writes nothing', linux, async t => {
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
  const roots = storeRoots(f, paused);
  for (const args of commands) {
    assertPending(f, args, roots, { text: interrupted, next: 'npx @cairn-ink/memory setup --local' });
  }
  assert.deepEqual(await readDescriptor(f.root, { allowV2: true }), paused);
});

test('a confirmed cutover whose activation receipt is lost never suggests --abort', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  operator(f, confirm);
  const active = await readDescriptor(f.root, { allowV2: true });
  unlinkSync(join(f.root, '.cutover-' + active.migration.cutover.id, 'activation.json'));
  for (const args of [['raw', 'list'], ['daemon', 'status', '--local'], ['uninstall', '--local'], ['pause']]) {
    const { status, output } = run(f, args);
    assert.equal(status, 2, args.join(' ') + '\n' + output);
    assert.ok(!flat(output).includes(pending) && !flat(output).includes(interrupted), args.join(' ') + '\n' + output);
    assert.doesNotMatch(output, /local-cutover --abort/u, args.join(' ') + '\n' + output);
  }
});

test('a verified cutover whose activation target is already published never suggests --abort', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  const { migration: { cutover } } = await readDescriptor(f.root, { allowV2: true });
  // Confirmation publishes this target before it switches any client. With the
  // receipt lost, the state looks verified, but rollback is no longer safe.
  const target = captureTargetFor(cutover.sourcePath, cutover.attemptId);
  writeFileSync(target, 'synthetic published target', { mode: 0o600 });
  t.after(() => { try { unlinkSync(target); } catch {} });
  for (const args of [['raw', 'list'], ['daemon', 'status', '--local'], ['uninstall', '--local'], ['pause']]) {
    const { status, output } = run(f, args);
    assert.equal(status, 2, args.join(' ') + '\n' + output);
    assert.ok(!flat(output).includes(pending) && !flat(output).includes(interrupted), args.join(' ') + '\n' + output);
    assert.doesNotMatch(output, /local-cutover --abort/u, args.join(' ') + '\n' + output);
  }
});

test('a prepare that reaches verified while raw or daemon waits for the lock gets the pending message', linux, async t => {
  const f = await legacyFixture(t);
  const descriptorPath = join(f.root, 'installation.json');
  const legacy = readFileSync(descriptorPath);
  assert.match(operator(f, setup), /Local cutover verified/u);
  const verifiedBytes = join(f.parent, 'verified-installation.json');
  writeFileSync(verifiedBytes, readFileSync(descriptorPath), { mode: 0o600 });
  const preload = join(f.parent, 'pending-race.mjs');
  writeFileSync(preload, racer, { mode: 0o600 });
  for (const args of [['raw', 'list'], ['daemon', 'status', '--local']]) {
    // The command first reads the legacy (pre-cutover) descriptor.
    writeFileSync(descriptorPath, legacy, { mode: 0o600 });
    const result = launch(f, installer, [...args, '--lang', 'en'], { preload, env: {
      PENDING_RACE_LOCK: join(f.root, '.setup.lock'), PENDING_RACE_DESCRIPTOR: descriptorPath, PENDING_RACE_BYTES: verifiedBytes } });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 2, args.join(' ') + '\n' + output);
    assert.ok(flat(output).includes(pending), args.join(' ') + '\n' + output);
    assert.doesNotMatch(output, /purge-config|cannot be read safely|memories are still on this computer/u, args.join(' ') + '\n' + output);
  }
  writeFileSync(descriptorPath, readFileSync(verifiedBytes), { mode: 0o600 });
});

test('a descriptor removed while raw waits for the lock keeps the recovery refusal', linux, async t => {
  const f = await legacyFixture(t);
  const descriptorPath = join(f.root, 'installation.json');
  const legacy = readFileSync(descriptorPath);
  assert.match(operator(f, setup), /Local cutover verified/u);
  const verified = readFileSync(descriptorPath);
  const preload = join(f.parent, 'pending-race.mjs');
  writeFileSync(preload, racer, { mode: 0o600 });
  // raw reads the legacy descriptor, then it disappears before the locked reread.
  writeFileSync(descriptorPath, legacy, { mode: 0o600 });
  const result = launch(f, installer, ['raw', 'list', '--lang', 'en'], { preload, env: {
    PENDING_RACE_LOCK: join(f.root, '.setup.lock'), PENDING_RACE_DESCRIPTOR: descriptorPath, PENDING_RACE_BYTES: '' } });
  const output = result.stdout + result.stderr;
  writeFileSync(descriptorPath, verified, { mode: 0o600 });
  assert.equal(result.status, 2, output);
  assert.match(flat(output), /The local installation record cannot be read safely\. Detach and purge it first\./u, output);
  assert.ok(!flat(output).includes(pending), output);
});
