import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, matchesGlob } from 'node:path';
import test from 'node:test';
import installerPackage from '../package.json' with { type: 'json' };
import { captureTargetFor } from '../lib/local-cutover-journal.mjs';
import { readDescriptor, vectorArguments, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { confirm, installer, launch, legacyFixture, linux, operator, prepare, setup } from './local-cutover-fix-support.mjs';

const detach = ['uninstall', '--local', '--yes'];
const issue = 'https://github.com/Cairn-ink/cairn-memory/issues';
const commandPrefix = 'npx @cairn-ink/memory';
const localUninstall = `${commandPrefix} uninstall --local`;
const purge = `${localUninstall} --purge-config`;
const legacyRecovery = 'The local installation record cannot be read safely. Detach and purge it first.';
const dataKept = 'Memory data is kept. You may delete it when you no longer need it.';
const uninstallPlan = 'Disable capture and remove its hooks, then detach cairn-local from the selected\n  tools. Keep data, capture identity and its pinned runtime.';
const privacyText = "Your memories are still on this computer. Don't delete any Cairn files or run other Cairn setup or uninstall commands. Open an issue at the link below. Issues are public: include only the line below, not your memories or file paths.";

test('M3: this file is selected by the core-next CI test glob', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/core-next.yml', import.meta.url), 'utf8');
  const glob = 'packages/setup/test/local-cutover*.test.mjs';
  assert.ok(workflow.includes(`node --test ${glob}`));
  assert.ok(matchesGlob(`packages/setup/test/${basename(import.meta.filename)}`, glob), import.meta.filename);
});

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
  const record = join(f.root, 'installation.json');
  const legacyRecord = readFileSync(record, 'utf8');
  assert.match(operator(f, prepare), /Local cutover verified/u);
  assert.match(operator(f, confirm), /Local cutover active/u);
  const { migration: { cutover } } = await readDescriptor(f.root, { allowV2: true });
  const maintenance = join(f.root, '.cutover-' + cutover.id);
  return { f, maintenance, record, legacyRecord,
    target: captureTargetFor(cutover.sourcePath, cutover.attemptId) };
}

function issueAdvice(output, f, key = 'local_recovery_required') {
  const diagnostic = `${key} ${installerPackage.version}`;
  assert.ok(output.replace(/\s+/gu, ' ').includes(privacyText), output);
  assert.ok(output.includes(`\n${issue}\n${diagnostic}\n`), output);
  assert.doesNotMatch(output, /purge|npx @cairn-ink\/memory|rm (?:--|-rf)/iu, output);
  assert.ok(!output.includes(f.root), output);
}

async function writeLegacyCaptureSettings(f) {
  const { engine, node } = await readDescriptor(f.root);
  writeFileSync(join(f.root, 'capture-settings.json'), JSON.stringify({ version: 1, clients: { claude: {
    enabled: false, noticed: true, engineId: engine.id, node,
  } } }), { mode: 0o600 });
}

test('H1: legacy capture survives configuration purge and keeps the ordinary orphan instructions', linux, async t => {
  const f = await legacyFixture(t);
  await writeLegacyCaptureSettings(f);
  mkdirSync(join(f.root, 'capture', 'claude'), { recursive: true, mode: 0o700 });
  operator(f, [...detach, '--purge-config']);
  assert.deepEqual(readdirSync(f.root).sort(), ['capture', 'capture-settings.json', 'engine']);
  const orphan = `Local memory has no valid installation record. Detach it first.\n${localUninstall}\n`;
  for (const args of [setup, ['status']]) await t.test(args.join(' '), () => {
    const output = operator(f, args, { code: 2 });
    assert.ok(output.endsWith(orphan), output);
    assert.doesNotMatch(output, /Open an issue/u);
  });
  await t.test('uninstall plan', () => {
    assert.equal(operator(f, ['uninstall', '--local'], { code: 2 }), `${uninstallPlan}\n${dataKept}\n`);
  });
  await t.test('confirmed uninstall', () => {
    const output = operator(f, detach);
    assert.ok(output.split('\n').includes(`rm -rf -- "${join(f.root, 'engine')}"`), output);
    assert.doesNotMatch(output, /Open an issue/u);
  });
});

for (const settings of [false, true]) {
  test(`H2: unreadable legacy record ${settings ? 'with' : 'without'} capture settings`, linux, async t => {
    const f = await legacyFixture(t);
    if (settings) await writeLegacyCaptureSettings(f);
    const record = join(f.root, 'installation.json');
    writeFileSync(record, '{broken');
    for (const args of [setup, ['status'], ['raw', 'list']]) await t.test(args.join(' '), () => {
      const output = operator(f, args, { code: 2 });
      const pathLine = args[0] === 'raw' ? '' : `"${record}"\n`;
      assert.ok(output.endsWith(`${legacyRecovery}\n${pathLine}${purge}\n`), output);
      assert.doesNotMatch(output, /Open an issue/u);
    });
    await t.test('confirmed purge is allowed', () => {
      const output = operator(f, [...detach, '--purge-config']);
      assert.ok(output.split('\n').includes(`"${record}"`), output);
      assert.equal(snapshot(record), null);
    });
  });
}

for (const kind of ['a plain file', 'an unreadable directory']) {
  test(`M1 and L4: unsafe root is ${kind}`, linux, async t => {
    const f = await legacyFixture(t);
    renameSync(f.root, join(f.parent, 'saved-local-root'));
    writeFileSync(join(f.home, '.claude.json'), '{"mcpServers":{}}');
    if (kind === 'a plain file') writeFileSync(f.root, 'synthetic root');
    else {
      mkdirSync(f.root, { mode: 0o700 });
      chmodSync(f.root, 0o000);
    }
    try {
      for (const args of [['status'], ['setup', '--cloud'], setup]) await t.test(args.join(' '), () => {
        const output = operator(f, args, { code: 2 });
        assert.ok(output.endsWith(`The local memory directory is unsafe. Check its path, owner and permissions.\n"${join(f.root, 'installation.json')}"\n${purge}\n`), output);
        if (args[0] === 'status') assert.match(output, /\nClaude Code\n  ✗ Plugin is not installed\n/u);
        assert.doesNotMatch(output, /Open an issue/u);
      });
    } finally {
      if (kind === 'an unreadable directory') chmodSync(f.root, 0o700);
    }
  });
}

test('M2: a healthy active store gives actionable refusals for unsupported controls', linux, async t => {
  const { f, target } = await activeFixture(t, { both: true, capture: true });
  const before = [snapshot(f.root), snapshot(target)];
  for (const args of [['pause'], ['resume'], ['config', '--local-capture', 'off'], ['uninstall'], ['uninstall', '--client', 'codex']]) {
    await t.test(args.join(' '), () => {
      const output = operator(f, args, { code: 2 });
      if (args[0] === 'uninstall') assert.ok(output.split('\n').includes(localUninstall), output);
      else assert.equal(output, 'This option is not available for the current local memory setup.\n');
      assert.doesNotMatch(output, /purge|Open an issue/u);
      assert.deepEqual([snapshot(f.root), snapshot(target)], before);
    });
  }
});

test('L2: uninstall does not say active data can be deleted', linux, async t => {
  const { f, record, target, legacyRecord } = await activeFixture(t, { capture: true });
  const active = readFileSync(record);
  // Detection sees a legacy record. The active record is restored at the lock.
  writeFileSync(record, legacyRecord);
  const preload = join(f.parent, 'restore-active-at-lock.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.promises.open;
    fs.promises.open = (path, ...args) => {
      if (path === ${JSON.stringify(join(f.root, '.setup.lock'))}) {
        fs.writeFileSync(${JSON.stringify(record)}, Buffer.from(${JSON.stringify(active.toString('base64'))}, 'base64'));
      }
      return open(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const store = snapshot(target), registrations = snapshot(join(f.home, '.claude.json'));
  await t.test('purge refused at the lock', () => {
    const output = operator(f, [...detach, '--purge-config'], { code: 2, preload });
    assert.match(output, /\nnpx @cairn-ink\/memory setup --local --withdraw-card-embeddings\n/u);
    assert.ok(!output.includes(issue), output);
    assert.doesNotMatch(output, /You may delete it|purge-config/u);
    assert.deepEqual(readFileSync(record), active);
    assert.deepEqual(snapshot(target), store);
    assert.deepEqual(snapshot(join(f.home, '.claude.json')), registrations);
  });
  await t.test('successful detach', () => {
    const output = operator(f, detach);
    assert.match(output, /Local memory detached\./u);
    assert.doesNotMatch(output, /You may delete it/u);
    assert.deepEqual(snapshot(target), store);
  });
});

test('L3: the legacy raw race prints the base purge command', linux, async t => {
  const f = await legacyFixture(t);
  const preload = join(f.parent, 'remove-at-lock.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.promises.open;
    fs.promises.open = (path, ...args) => {
      if (path === ${JSON.stringify(join(f.root, '.setup.lock'))}) fs.unlinkSync(${JSON.stringify(join(f.root, 'installation.json'))});
      return open(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  assert.equal(operator(f, ['raw', 'list'], { code: 2, preload }), `${legacyRecovery}\n${purge}\n`);
});

test('L4: legacy dry-run prints the unreadable record text and path', linux, async t => {
  const f = await legacyFixture(t);
  const record = join(f.root, 'installation.json');
  writeFileSync(record, '{broken');
  const output = operator(f, [...setup, '--dry-run']);
  assert.ok(output.endsWith(`${legacyRecovery}\n"${record}"\n`), output);
  assert.match(output, /Preview:/u);
});

test('L4: the legacy uninstall retry preserves --purge-config', linux, async t => {
  const f = await legacyFixture(t);
  const lock = join(f.root, '.setup.lock');
  writeFileSync(lock, '{}', { mode: 0o600 });
  const output = operator(f, [...detach, '--purge-config'], { code: 2 });
  assert.ok(output.endsWith(`${dataKept}\n${localUninstall} --yes --purge-config\n`), output);
});

test('L4: malformed legacy capture settings keep the base recovery and retry text', linux, async t => {
  const f = await legacyFixture(t);
  writeFileSync(join(f.root, 'capture-settings.json'), '{broken', { mode: 0o600 });
  await t.test('config', () => {
    assert.equal(operator(f, ['config', '--local-capture', 'off'], { code: 2 }), `${legacyRecovery}\n${purge}\n`);
  });
  await t.test('uninstall', () => {
    assert.equal(operator(f, detach, { code: 2 }),
      `${uninstallPlan}\n${dataKept}\n${legacyRecovery}\n${purge}\n${dataKept}\n${localUninstall} --yes\n`);
  });
});

test('the zh active cutover purge refusal gives the card-embedding withdrawal advice', linux, async t => {
  const { f } = await activeFixture(t);
  const result = launch(f, installer, [...detach, '--purge-config', '--lang', 'zh']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const expected = 'Cairn 會保留已升級的本機儲存庫設定。若只要刪除卡片 embedding 的同意紀錄，請執行';
  // The display writer may wrap between Chinese characters or at a space.
  assert.ok(result.stdout.replace(/\s+/gu, '').includes(expected.replace(/\s+/gu, '')), result.stdout);
  assert.match(result.stdout, /\nnpx @cairn-ink\/memory setup --local --withdraw-card-embeddings\n/u);
  assert.ok(!result.stdout.includes(issue), result.stdout);
});

test('a confirmed cutover refuses configuration removal before detaching or changing files', linux, async t => {
  const { f, target } = await activeFixture(t, { capture: true });
  writeFileSync(join(f.root, '.npmrc'), 'audit=false\n', { mode: 0o600 });
  writeFileSync(join(f.root, '.legacy-cutover.json'), '{}\n', { mode: 0o600 });
  const before = [snapshot(f.root), snapshot(target), snapshot(join(f.home, '.claude.json'))];
  for (const args of [['uninstall', '--local', '--purge-config'], [...detach, '--purge-config']]) {
    const output = operator(f, args, { code: 2 });
    const withdrawal = /\nnpx @cairn-ink\/memory setup --local --withdraw-card-embeddings\n/u;
    assert.match(output, withdrawal);
    assert.doesNotMatch(output.replace(withdrawal, '\n'), /purge|npx @cairn-ink\/memory|rm (?:--|-rf)/iu, output);
    assert.ok(!output.includes(f.root), output);
    assert.ok(!output.includes(issue), output);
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
  const { f, maintenance, record } = await activeFixture(t);
  unlinkSync(join(maintenance, 'activation.json'));
  const before = snapshot(f.root);
  for (const args of [setup, ['status'], ['raw', 'list'], ['daemon', 'status', '--local'], detach, ['pause']]) {
    await t.test(args.join(' '), () => {
      issueAdvice(operator(f, args, { code: 2 }), f);
      assert.deepEqual(snapshot(f.root), before);
    });
  }
  await t.test('an unreadable record still gives issue advice with the attempt and engine retained', () => {
    writeFileSync(record, '{broken');
    const damaged = snapshot(f.root);
    for (const args of [setup, ['status'], ['raw', 'list'], [...detach, '--purge-config']]) {
      issueAdvice(operator(f, args, { code: 2 }), f);
      assert.deepEqual(snapshot(f.root), damaged);
    }
  });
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
