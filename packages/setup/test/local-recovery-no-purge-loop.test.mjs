import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import installerPackage from '../package.json' with { type: 'json' };
import { captureTargetFor } from '../lib/local-cutover-journal.mjs';
import { readDescriptor, vectorArguments, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { confirm, installer, launch, legacyFixture, linux, operator, prepare, setup } from './local-cutover-fix-support.mjs';

const detach = ['uninstall', '--local', '--yes'];
const issue = 'https://github.com/Cairn-ink/cairn-memory/issues';
const commandPrefix = 'npx @cairn-ink/memory';

function snapshot(path) {
  try {
    const stat = lstatSync(path);
    const { mode, ino } = stat;
    if (stat.isDirectory()) return [mode, ino, readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])];
    if (stat.isSymbolicLink()) return [mode, ino, readlinkSync(path)];
    return [mode, ino, createHash('sha256').update(readFileSync(path)).digest('hex')];
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function activeFixture(t, { internal = false, ...options } = {}) {
  const f = await legacyFixture(t, options);
  if (internal) {
    const settings = join(f.home, '.claude.json');
    const config = JSON.parse(readFileSync(settings, 'utf8'));
    await withLocalLock(f.root, async () => {
      const descriptor = await readDescriptor(f.root);
      const database = join(f.root, 'data/memory.sqlite');
      mkdirSync(join(f.root, 'data'), { mode: 0o700 });
      renameSync(f.database, database);
      f.database = database;
      descriptor.database = { path: database, external: false };
      const { vector } = descriptor.clients.claude;
      vector.databasePath = database;
      config.mcpServers['cairn-local'].args = vectorArguments(f.root, vector);
      writeFileSync(settings, JSON.stringify(config));
      await writeDescriptor(f.root, descriptor);
    });
  }
  assert.match(operator(f, prepare), /Local cutover verified/u);
  assert.match(operator(f, confirm), /Local cutover active/u);
  const { migration: { cutover } } = await readDescriptor(f.root, { allowV2: true });
  const maintenance = join(f.root, '.cutover-' + cutover.id);
  return { f, maintenance, record: join(f.root, 'installation.json'),
    target: captureTargetFor(cutover.sourcePath, cutover.attemptId) };
}

function issueAdvice(output, f, key = 'local_recovery_required') {
  const flat = output.replace(/\s+/gu, ' ');
  assert.match(flat, /Your memories are still on this computer\./u, output);
  assert.match(flat, /Do not delete any files or run any commands\./u, output);
  assert.ok(output.includes(issue), output);
  assert.doesNotMatch(output, /purge|npx @cairn-ink\/memory|rm (?:--|-rf)/iu, output);
  assert.ok(output.split('\n').includes(`${key} ${installerPackage.version}`), output);
  assert.ok(!output.includes(f.root), output);
}

test('a confirmed cutover refuses configuration removal before detaching or changing files', linux, async t => {
  const { f, target } = await activeFixture(t, { capture: true });
  writeFileSync(join(f.root, '.npmrc'), 'audit=false\n', { mode: 0o600 });
  writeFileSync(join(f.root, '.legacy-cutover.json'), '{}\n', { mode: 0o600 });
  const before = [snapshot(f.root), snapshot(target), snapshot(join(f.home, '.claude.json'))];
  for (const args of [['uninstall', '--local', '--purge-config'], [...detach, '--purge-config']]) {
    issueAdvice(operator(f, args, { code: 2 }), f);
    assert.deepEqual([snapshot(f.root), snapshot(target), snapshot(join(f.home, '.claude.json'))], before);
  }
});

for (const evidence of ['capture store', 'capture state']) {
  test(`setup and uninstall with a missing record and ${evidence} stop without changing files`, linux, async t => {
    const { f, maintenance, record, target } = await activeFixture(t, evidence === 'capture store' ? { internal: true } : { capture: true });
    const descriptor = await readDescriptor(f.root, { allowV2: true });
    const preferences = join(f.root, 'capture-settings.json');
    writeFileSync(preferences, JSON.stringify({ version: 1, clients: { claude: {
      enabled: false, noticed: true, engineId: descriptor.migration.sourceEngineId, node: descriptor.node,
    } } }), { mode: 0o600 });
    operator(f, detach);
    assert.ok(lstatSync(join(f.root, 'engine')).isDirectory());
    unlinkSync(record);
    unlinkSync(preferences);
    const savedMaintenance = join(f.parent, 'saved-maintenance');
    renameSync(maintenance, savedMaintenance);
    const retained = () => [snapshot(f.root), snapshot(target), snapshot(savedMaintenance), snapshot(join(f.home, '.claude.json'))];
    const before = retained();
    for (const args of [setup, ['uninstall', '--local'], detach, [...detach, '--purge-config']]) {
      await t.test(args.join(' '), () => {
        issueAdvice(operator(f, args, { code: 2 }), f, 'local_orphan');
        assert.deepEqual(retained(), before);
      });
    }
  });
}

test('recovery output for an active store uses issue advice when its activation receipt is missing', linux, async t => {
  const { f, maintenance } = await activeFixture(t);
  unlinkSync(join(maintenance, 'activation.json'));
  const before = snapshot(f.root);
  for (const args of [setup, ['status'], ['raw', 'list'], ['daemon', 'status', '--local'], detach, ['pause']]) {
    await t.test(args.join(' '), () => {
      issueAdvice(operator(f, args, { code: 2 }), f);
      assert.deepEqual(snapshot(f.root), before);
    });
  }
});

test('an unreadable active record uses issue advice across setup, raw, status, and prepare', linux, async t => {
  const { f, record } = await activeFixture(t);
  writeFileSync(record, '{broken');
  const before = snapshot(f.root);
  for (const args of [setup, [...setup, '--dry-run'], ['raw', 'list'], ['status'], prepare, [...detach, '--purge-config']]) {
    await t.test(args.join(' '), () => {
      issueAdvice(operator(f, args, { code: args.includes('--dry-run') ? 0 : 2 }), f);
      assert.deepEqual(snapshot(f.root), before);
    });
  }
  const cliState = join(f.parent, 'claude-state.json');
  writeFileSync(cliState, '{"fail":"plugin list --json"}');
  const output = operator(f, [...setup, '--dry-run'], { code: 2 });
  assert.match(output, /Cannot inspect Claude Code/u);
  assert.doesNotMatch(output, /purge/iu);
  assert.deepEqual(snapshot(f.root), before);
});

test('invalid fields in an active descriptor preserve the store and give only issue advice', linux, async t => {
  const { f, record, target } = await activeFixture(t);
  const descriptor = await readDescriptor(f.root, { allowV2: true });
  const store = snapshot(target);
  for (const [name, change] of [
    ['unexpected field', d => { d.extra = true; }],
    ['database ownership', d => { d.database.external = false; }],
    ['engine', d => { d.engine.sha256 = 'invalid'; }],
    ['migration', d => { d.migration.state = 'invalid'; }],
    ['cutover', d => { d.migration.cutover.attemptId = 'invalid'; }],
    ['null cutover', d => { d.migration.cutover = null; }],
    ['node path', d => { d.node = 'relative'; }],
    ['client vector', d => { d.clients.claude.vector.databasePath = '/wrong'; }],
    ['operation', d => { d.operation = { kind: 'invalid' }; }],
    ['pending without an operation', d => { d.state = 'pending'; }],
    ['installed without a node', d => { d.node = null; }],
    ['uninstalling without an operation', d => { d.state = 'uninstalling'; }],
    ['uninstalled with an engine', d => { d.state = 'uninstalled'; }],
  ]) {
    await t.test(name, () => {
      const invalid = structuredClone(descriptor);
      change(invalid);
      const bytes = JSON.stringify(invalid);
      writeFileSync(record, bytes);
      issueAdvice(operator(f, setup, { code: 2 }), f);
      assert.equal(readFileSync(record, 'utf8'), bytes);
      assert.deepEqual(snapshot(target), store);
    });
  }
});

test('an active descriptor or repair fence changing before the lock gives only issue advice', linux, async t => {
  const { f, record, maintenance } = await activeFixture(t);
  const preload = join(f.parent, 'change-at-lock.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.promises.open;
    fs.promises.open = (path, ...args) => {
      if (path === ${JSON.stringify(join(f.root, '.setup.lock'))}) {
        const { TEST_PATH, TEST_CONTENT } = process.env;
        if (TEST_CONTENT) fs.writeFileSync(TEST_PATH, TEST_CONTENT, { mode: 0o600 });
        else fs.unlinkSync(TEST_PATH);
      }
      return open(path, ...args);
    };
    syncBuiltinESMExports();
  `, { mode: 0o600 });
  const activation = join(maintenance, 'activation.json'), fence = join(maintenance, 'repair.json');
  const recordBytes = readFileSync(record), activationBytes = readFileSync(activation);
  const changed = JSON.parse(recordBytes);
  changed.updatedAt = '2020-01-01T00:00:00.000Z';
  for (const [path, content, commands] of [
    [record, JSON.stringify(changed), [setup, detach, ['raw', 'list']]],
    [fence, '{}', [setup]],
    [activation, '', [setup, detach]],
  ]) {
    for (const args of commands) {
      await t.test(args.join(' ') + ' with changed ' + path.split('/').at(-1), () => {
        try {
          issueAdvice(operator(f, args, { code: 2, preload, env: { TEST_PATH: path, TEST_CONTENT: content } }), f);
        } finally {
          if (path === fence) unlinkSync(fence);
          else writeFileSync(path, path === record ? recordBytes : activationBytes, { mode: 0o600 });
        }
      });
    }
  }
});

test('active repair and detach refusals leave the store reachable by its record', linux, async t => {
  const { f, maintenance, record, target } = await activeFixture(t, { capture: true });
  const repair = join(maintenance, 'repair.json');
  for (const [name, bytes] of [['invalid repair fence', 'false'], ['incompatible engine switch', '{}']]) {
    await t.test(name, () => {
      writeFileSync(repair, bytes, { mode: 0o600 });
      issueAdvice(operator(f, setup, { code: 2 }), f);
    });
  }
  unlinkSync(repair);
  const preferences = join(f.root, 'capture-settings.json');
  for (const invalid of ['{', '{}', '{"version":1,"clients":{"claude":{}}}']) {
    await t.test('invalid capture settings ' + invalid, () => {
      writeFileSync(preferences, invalid, { mode: 0o600 });
      issueAdvice(operator(f, setup, { code: 2 }), f);
    });
  }
  unlinkSync(preferences);
  const journal = join(maintenance, 'capture-claude.json');
  const store = snapshot(target);
  const legacy = join(f.root, 'capture', 'claude');
  const { generation, settings } = JSON.parse(readFileSync(journal, 'utf8'));
  const binding = join(legacy, 'core-' + generation, 'binding.json');
  for (const [name, path, change] of [
    ['invalid capture journal', journal, () => ({})],
    ['invalid legacy capture receipt', join(legacy, 'installation.json'), () => ({})],
    ['wrong binding identity', binding, value => ({ ...value, attestation: '0'.repeat(64) })],
    ['wrong binding inode', binding, value => ({ ...value, inode: String(BigInt(value.inode) + 1n) })],
    ['no published hooks', journal, value => ({ ...value, published: '{"hooks":{}}' })],
    ['native hooks array', settings, () => ({ hooks: [] })],
    ['native event is not an array', settings, () => ({ hooks: { SessionStart: {} } })],
    ['native hook group has no hooks', settings, () => ({ hooks: { SessionStart: [{}] } })],
  ]) {
    await t.test(name, () => {
      const original = readFileSync(path, 'utf8');
      try {
        writeFileSync(path, JSON.stringify(change(JSON.parse(original))));
        issueAdvice(operator(f, detach, { code: 2 }), f);
      } finally {
        writeFileSync(path, original);
      }
    });
  }
  assert.ok(snapshot(record), 'the installation record must still exist');
  assert.deepEqual(snapshot(target), store);
});

test('following the active recovery instructions finishes a reattachment without repeating a state', linux, async t => {
  const { f, record, target } = await activeFixture(t, { capture: true });
  operator(f, detach);
  const preload = join(f.parent, 'interrupt-reattach.mjs');
  const errors = new URL('../lib/errors.mjs', import.meta.url).href;
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { SetupError } from ${JSON.stringify(errors)};
    const rename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      await rename(from, to);
      if (to === ${JSON.stringify(record)} && JSON.parse(fs.readFileSync(to)).state === 'pending') {
        throw new SetupError('local_recovery_required', 75);
      }
    };
    syncBuiltinESMExports();
  `, { mode: 0o600 });
  operator(f, setup, { code: 75, preload });
  const pending = readFileSync(record, 'utf8');
  await t.test('a corrupt pending checkpoint stops with issue advice', () => {
    const invalid = JSON.parse(pending);
    invalid.operation.checkpoints.claude.destination = 'relative';
    try {
      writeFileSync(record, JSON.stringify(invalid));
      issueAdvice(operator(f, setup, { code: 2 }), f);
    } finally {
      writeFileSync(record, pending);
    }
  });
  const seen = new Set();
  let args = [...setup, '--client', 'codex'], succeeded = false;
  for (let step = 0; step < 5; step++) {
    const result = launch(f, installer, [...args, '--lang', 'en']);
    if (result.status === 0) { succeeded = true; break; }
    const state = JSON.stringify(snapshot(f.root));
    assert.ok(!seen.has(state), result.stdout + result.stderr);
    seen.add(state);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /purge/iu);
    const commands = result.stdout.split('\n').filter(line => line.startsWith(commandPrefix));
    if (!commands.length) { issueAdvice(result.stdout, f); break; }
    assert.deepEqual(commands, ['npx @cairn-ink/memory@latest setup --local']);
    // Execute the printed arguments against this installer build in the same fixture.
    args = commands[0].split(' ').slice(2);
  }
  assert.ok(succeeded, 'the installer can finish this pending reattachment');
  const current = await readDescriptor(f.root, { allowV2: true });
  assert.equal(current.state, 'installed');
  assert.equal(current.clients.claude.vector.databasePath, target);
});
