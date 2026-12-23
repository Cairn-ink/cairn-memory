import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setupLocalRaw, createLocalRawSetup } from '../../../integrations/client/raw/local-setup.mjs';
import { golden, withStdio } from '../../../packaging/test/fixtures/local-host-wire-replay.mjs';
import { buildInstalledDocumentCards, documentTopics, scalar, withInstalledMcp } from '../../../tools/testing/local-cutover-keyed-fixture.mjs';
import { installedCutoverState } from '../lib/local-cutover-command.mjs';
import { captureTargetFor } from '../lib/local-cutover-journal.mjs';
import { legacyProvenanceFile, readDescriptor } from '../lib/local-descriptor.mjs';
import { readBundledCoreLocal } from '../lib/local-engine.mjs';
import { claude, codex, confirm, installer, launch, legacyFixture, linux, makeCapturePayload, operator, prepare, providerFixture, readJSON, setup } from './local-cutover-fix-support.mjs';

const detach = ['uninstall', '--local', '--yes'];
const purge = [...detach, '--purge-config'];
const capture = value => ['config', '--local-capture', value];
const file = (path, text) => writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
const fingerprint = path => {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return [dev, ino, createHash('sha256').update(readFileSync(path)).digest('hex')];
};

function activate(f) {
  assert.match(operator(f, prepare), /Local cutover verified/u);
  assert.match(operator(f, confirm), /Local cutover active/u);
  const record = join(f.root, 'installation.json');
  const { migration: { cutover } } = readJSON(record);
  const maintenance = join(f.root, '.cutover-' + cutover.id);
  assert.equal(readJSON(join(maintenance, 'activation.json')).phase, 'active');
  const target = captureTargetFor(cutover.sourcePath, cutover.attemptId);
  assert.equal(claude(f).args[2], target);
  return { record, maintenance, target };
}

// Use the shipped legacy archive and CI's installed pins, as in local-cutover-07x-fresh.
// No registry or prewarmed npm cache is needed to run a real fresh setup.
function offlineSetup(f) {
  const preload = join(f.parent, 'stage-offline.mjs');
  const adapters = fileURLToPath(new URL('../../../adapters/', import.meta.url));
  const stage = `
    const { cpSync, mkdirSync, renameSync } = require('node:fs');
    const { join } = require('node:path');
    const modules = join(process.argv[1], 'node_modules');
    mkdirSync(modules, { recursive: true });
    require('node:child_process').execFileSync('/usr/bin/tar', ['-xzf', process.argv[2], '-C', modules],
      { env: { PATH: '/usr/bin:/bin' } });
    renameSync(join(modules, 'package'), join(modules, 'cairn-memory-local-preview'));
    for (const name of ['@modelcontextprotocol/core', '@modelcontextprotocol/server', 'zod', 'tiktoken']) {
      cpSync(join(${JSON.stringify(adapters)}, name === 'tiktoken' ? 'openai' : 'mcp', 'node_modules', name),
        join(modules, name), { recursive: true });
    }
  `;
  file(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawn;
    cp.spawn = (program, args, options) => program === 'npm' && args.at(-1).endsWith('.tgz')
      ? spawn(process.execPath, ['-e', ${JSON.stringify(stage)}, args[args.indexOf('--prefix') + 1], args.at(-1)], options)
      : spawn(program, args, options);
    syncBuiltinESMExports();
  `);
  return (args = setup, code = 0, entry = installer) => operator(f, args, { code, preload, entry });
}

test('active purge removes exactly the five config paths and fresh setup leaves the old store and Raw intact', linux, async t => {
  const f = await legacyFixture(t);
  operator(f, purge);
  f.database = join(f.root, 'data/memory.sqlite');
  const install = offlineSetup(f);
  assert.match(install(), /Claude Code local capture: on/u);
  const original = await readDescriptor(f.root);
  const { record, maintenance, target } = activate(f);
  const provenance = join(f.root, legacyProvenanceFile), npmrc = join(f.root, '.npmrc');
  file(provenance, '{}\n');
  const consent = join(maintenance, 'provider-consent.json');
  file(consent, JSON.stringify({ version: 2, owner: original.ownerId, project: null, profile: 'openai-baseline-v2' }) + '\n');
  f.sourceRoot = join(f.home, '.claude/projects');
  const { generation } = readJSON(join(maintenance, 'capture-claude.json'));
  const installation = join(f.root, 'capture', 'claude', 'core-' + generation);
  const session = randomUUID();
  for (const event of ['SessionStart', 'Stop']) {
    const result = launch(f, join(dirname(claude(f).args[0]), 'capture-cli.mjs'),
      ['hook', '--installation', installation, '--event', event], { input: makeCapturePayload(f, session, event) });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(JSON.parse(operator(f, ['raw', 'list', '--client', 'claude'])).messageCount, 1);
  const raw = join(f.sourceRoot, session + '.jsonl');
  for (const tail of ['-wal', '-shm']) if (!existsSync(target + tail)) file(target + tail, 'synthetic companion');
  const kept = () => [target, target + '-wal', target + '-shm', raw].map(fingerprint);
  const budget = 'capture-usage/local-setup-budget.json';
  const oldBudget = fingerprint(join(f.root, budget));
  const before = kept();
  const backup = join(f.root, 'backups', 'sqlite-v9-to-v10-' + randomUUID() + '-' + randomUUID());
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  file(join(backup, 'store.sqlite'), 'synthetic older copy');
  const settings = join(f.root, 'capture-settings.json');
  const preferences = readJSON(settings);
  preferences.clients.claude.node = join(f.parent, 'missing-node');
  writeFileSync(settings, JSON.stringify(preferences));
  const output = operator(f, purge);
  const lines = output.trimEnd().split('\n');
  const removed = lines.filter((_, i) => lines[i - 1]?.trim().startsWith('Removed:'));
  const paths = [maintenance, f.database, provenance, npmrc, record];
  assert.deepEqual(removed, ['claude: cairn-local', ...paths.map(path => '"' + path + '"')]);
  assert.equal(lines[lines.indexOf('"' + f.database + '"') - 1].trim(), 'Removed: retired marker');
  assert.match(output, /may still\s+finish/u);
  assert.equal(lstatSync(join(f.root, 'purged.json')).mode & 0o777, 0o600);
  const retained = join(f.root, '.retained-capture-' + readJSON(join(f.root, 'purged.json')).stores[0].attempt);
  assert.equal(lstatSync(retained).mode & 0o777, 0o700);
  for (const name of ['capture', 'capture-usage']) {
    assert.ok(existsSync(join(retained, name)));
    assert.ok(!existsSync(join(f.root, name)));
  }
  for (const path of [...paths, consent]) assert.equal(existsSync(path), false, path);
  assert.equal(claude(f), undefined);
  assert.deepEqual(readJSON(join(f.home, '.claude/settings.json')).hooks, {});
  assert.ok(existsSync(join(f.root, 'engine')));
  for (const message of [output, ...[['status'], ['uninstall', '--local'], purge].map(args => {
    const result = operator(f, args);
    assert.match(result, /Local memory is not installed/u);
    assert.doesNotMatch(result, /Open an issue|recovery/iu);
    return result;
  })]) {
    assert.match(message, /Memory data is kept/u);
    for (const path of [target, target + '-wal', target + '-shm', backup, retained]) assert.ok(message.includes(path), message);
  }
  assert.deepEqual(kept(), before);
  assert.deepEqual(fingerprint(join(retained, budget)), oldBudget);
  const other = join(f.root, 'data', 'unrecorded.sqlite');
  file(other, 'unrelated');
  for (const args of [setup, ['status'], purge]) operator(f, args, { code: 2 });
  assert.equal(readFileSync(other, 'utf8'), 'unrelated');
  unlinkSync(other);
  const old = join(f.parent, 'original-store');
  renameSync(target, old);
  file(target, readFileSync(old));
  for (const args of [setup, ['status'], purge]) operator(f, args, { code: 2 });
  renameSync(old, target);
  // Interrupt fresh setup after publishing intent. The old runtime must
  // never suppress the new notice or become the new capture runtime.
  const fail = join(f.parent, 'fail-first-setup.mjs');
  file(fail, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === ${JSON.stringify(record)}) throw new Error('interrupted');
    };
    syncBuiltinESMExports();
  `);
  operator(f, setup, { code: 2, preload: fail });
  assert.equal(readJSON(record).state, 'pending');
  const installed = install();
  assert.match(installed, /Claude Code local capture: on by default/u);
  assert.match(installed, /Claude Code local capture: on \(on\)/u);
  const fresh = await readDescriptor(f.root, { allowV2: true });
  assert.equal(fresh.state, 'installed');
  assert.notEqual(fresh.ownerId, original.ownerId);
  const archived = readdirSync(f.root).filter(name => name.startsWith('.retained-capture-'));
  assert.equal(archived.length, 1);
  assert.deepEqual(fingerprint(join(f.root, archived[0], budget)), oldBudget);
  assert.equal(readJSON(join(f.root, budget)).namespace.ownerId, fresh.ownerId);
  assert.equal(readJSON(settings).clients.claude.node, process.execPath);
  assert.notEqual(claude(f).args[2], target);
  assert.equal(fresh.version, 'cairn-local-installation-v1');
  assert.ok(operator(f, purge).includes(target));
  assert.ok(!existsSync(record));
  assert.match(operator(f, ['status']), /Local memory is not installed/u);
  assert.deepEqual(kept(), before);
  const legacy = fingerprint(fresh.database.path);
  for (const args of [setup, [...setup, '--db', fresh.database.path]]) {
    assert.match(operator(f, args, { code: 2 }), /A previous installation used this location/u);
    assert.equal(claude(f), undefined);
    assert.ok(!existsSync(record));
    assert.deepEqual(fingerprint(fresh.database.path), legacy);
  }
  for (const path of [target, target + '-wal', target + '-shm', fresh.database.path]) {
    unlinkSync(path);
    assert.ok(!operator(f, ['status']).includes('"' + path + '"'));
  }
});

test('active purge rejects a client and detaches both clients without removing the external store', linux, async t => {
  const f = await legacyFixture(t, { both: true });
  const { record, target } = activate(f);
  const before = fingerprint(target), descriptor = fingerprint(record);
  operator(f, [...purge, '--client', 'claude'], { code: 2 });
  assert.deepEqual(fingerprint(record), descriptor);
  assert.ok(claude(f) && await codex(f));
  const output = operator(f, purge);
  assert.match(output, /claude: cairn-local[\s\S]*codex: cairn-local/u);
  assert.equal(claude(f), undefined);
  assert.equal(await codex(f), undefined);
  for (const path of [f.database, record, join(f.root, 'engine')]) assert.equal(existsSync(path), false);
  assert.deepEqual(fingerprint(target), before);
  const alias = join(f.parent, 'alias.sqlite');
  symlinkSync(target, alias);
  const guard = join(f.parent, 'no-open.mjs');
  file(guard, `
    import fs from 'node:fs';
    import sqlite from 'node:sqlite';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    for (const [object, key] of [[fs, 'openSync'], [fs, 'readFileSync'], [fs.promises, 'open'],
        [fs.promises, 'readFile'], [sqlite, 'DatabaseSync'], [cp, 'spawn'], [cp, 'spawnSync']]) {
      object[key] = new Proxy(object[key], {
        apply(fn, receiver, args) {
          if (args[0] === ${JSON.stringify(target)} || object === cp && args[1]?.includes(${JSON.stringify(target)})) process.exit(88);
          return Reflect.apply(fn, receiver, args);
        },
        construct(fn, args) {
          if (args[0] === ${JSON.stringify(target)}) process.exit(88);
          return Reflect.construct(fn, args);
        },
      });
    }
    syncBuiltinESMExports();
  `);
  for (const path of [target, alias]) {
    assert.match(operator(f, [...setup, '--db', path], { code: 2, preload: guard }), /A previous installation used this location/u);
    assert.ok(!existsSync(record));
  }
});

test('purge refuses a real SQLite file, changed bytes, multiple links and unexpected maintenance data before detaching', linux, async t => {
  const f = await legacyFixture(t);
  const { record, target, maintenance } = activate(f);
  const saved = f.database + '.saved';
  renameSync(f.database, saved);
  const original = fingerprint(record), store = fingerprint(target);
  const refuse = () => {
    const source = fingerprint(f.database);
    operator(f, purge, { code: 2 });
    assert.deepEqual(fingerprint(f.database), source);
    assert.deepEqual(fingerprint(record), original);
    assert.deepEqual(fingerprint(target), store);
    assert.equal(claude(f).args[2], target);
  };
  file(f.database, readFileSync(target));
  refuse();
  writeFileSync(f.database, Buffer.alloc(lstatSync(saved).size, 65));
  refuse();
  unlinkSync(f.database);
  linkSync(saved, f.database);
  refuse();
  unlinkSync(saved);
  const other = join(maintenance, 'other.sqlite');
  file(other, readFileSync(target));
  refuse();
  assert.ok(existsSync(other));
});

test('a different inode with identical tombstone bytes is refused at removal', linux, async t => {
  const f = await legacyFixture(t);
  const { record, maintenance, target } = activate(f);
  const before = fingerprint(target);
  const replacement = f.database + '.replacement';
  file(replacement, readFileSync(f.database));
  const identity = fingerprint(replacement);
  const preload = join(f.parent, 'replace-on-detach.mjs');
  file(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      await rename(from, to);
      if (to === ${JSON.stringify(record)} && JSON.parse(fs.readFileSync(to)).state === 'uninstalled') {
        fs.renameSync(${JSON.stringify(replacement)}, ${JSON.stringify(f.database)});
      }
    };
    syncBuiltinESMExports();
  `);
  operator(f, purge, { code: 2, preload });
  assert.deepEqual(fingerprint(f.database), identity);
  assert.deepEqual(fingerprint(target), before);
  assert.ok(existsSync(record) && existsSync(maintenance));
});

test('pending, aborting, reclaiming and repairing cutovers cannot be purged', linux, async t => {
  const f = await legacyFixture(t);
  operator(f, prepare);
  const record = join(f.root, 'installation.json'), pending = readFileSync(record);
  const original = fingerprint(f.database);
  const settings = join(f.root, 'capture-settings.json');
  // Nothing can save here, so turning saving off only records the choice.
  const recordsOff = () => {
    const before = existsSync(settings) ? readJSON(settings).clients.claude.decision : undefined;
    operator(f, capture('off'));
    const { clients } = readJSON(settings);
    assert.deepEqual([clients.claude.enabled, clients.codex.enabled], [false, false]);
    assert.notEqual(clients.claude.decision, before);
  };
  for (const state of ['pending', 'aborting', 'reclaiming']) {
    const value = JSON.parse(pending);
    if (state === 'aborting') value.migration.cutover.aborting = true;
    if (state === 'reclaiming') {
      value.migration.cutover.reclaiming = true;
      Object.assign(value.migration, { state: 'paused-recovery', resumeFrom: 'verified' });
    }
    writeFileSync(record, JSON.stringify(value));
    await readDescriptor(f.root, { allowV2: true });
    const before = fingerprint(record);
    const output = operator(f, purge, { code: 2 });
    assert.match(output, /--withdraw-card-embeddings/u);
    recordsOff();
    assert.deepEqual(fingerprint(record), before);
    assert.deepEqual(fingerprint(f.database), original);
  }
  writeFileSync(record, pending);
  operator(f, confirm);
  const directory = join(f.root, '.cutover-' + readJSON(record).migration.cutover.id);
  const activation = join(directory, 'activation.json');
  const active = readJSON(activation);
  writeFileSync(activation, JSON.stringify({ ...active, phase: 'reclaimed' }));
  operator(f, purge, { code: 2 });
  assert.ok(claude(f) && existsSync(record));
  writeFileSync(activation, JSON.stringify(active));
  const fence = join(directory, 'repair.json');
  file(join(directory, 'provider-consent.json'), JSON.stringify({ version: 2, owner: readJSON(record).ownerId, project: null, profile: 'openai-baseline-v2' }));
  const intent = join(directory, 'sqlite-v9-to-v10.json');
  file(intent, '{"phase":"intent"}');
  assert.match(operator(f, purge, { code: 2 }), /--withdraw-card-embeddings/u);
  unlinkSync(intent);
  file(fence, '{}\n');
  const before = fingerprint(record);
  assert.match(operator(f, purge, { code: 2 }), /--withdraw-card-embeddings/u);
  recordsOff();
  assert.deepEqual(fingerprint(record), before);
  assert.ok(existsSync(fence));
});

test('active capture off respects client selection, stays off across setup and explains unsupported on', linux, async t => {
  const f = await legacyFixture(t, { both: true, capture: true });
  const codexHooks = join(f.env.CODEX_HOME, 'hooks.json');
  const installationDirectory = join(f.root, 'capture/codex');
  const support = join(f.env.CODEX_HOME, 'support'), sourceRoot = join(f.env.CODEX_HOME, 'sessions');
  const qualificationConfigPath = join(support, 'installation.json');
  mkdirSync(join(support, 'qualification'), { mode: 0o700, recursive: true });
  mkdirSync(sourceRoot, { mode: 0o700 });
  file(qualificationConfigPath, '{}');
  file(codexHooks, '{}');
  const { request } = readJSON(join(f.root, 'capture/claude/installation.json'));
  assert.equal((await setupLocalRaw({ ...request, client: 'codex', sourceRoot, installationDirectory,
    installation: { qualificationConfigPath }, clientConfigPath: codexHooks })).status, 'prepared');
  assert.equal((await createLocalRawSetup({ installationDirectory }).activate()).status, 'active');
  const { record, target } = activate(f);
  assert.match(readFileSync(codexHooks, 'utf8'), /capture-cli/u);
  const { node, migration } = readJSON(record);
  const settings = join(f.root, 'capture-settings.json'), native = join(f.home, '.claude/settings.json');
  file(settings, JSON.stringify({ version: 1, clients: { claude: {
    enabled: true, noticed: true, engineId: migration.sourceEngineId, node,
  } } }));
  const hooks = fingerprint(native), db = fingerprint(target);
  assert.match(operator(f, [...capture('off'), '--client', 'codex']), /Codex local capture: off/u);
  assert.deepEqual(fingerprint(native), hooks);
  assert.deepEqual(readJSON(codexHooks).hooks, {});
  assert.equal(readJSON(settings).clients.codex.enabled, false);
  assert.match(operator(f, [...capture('off'), '--client', 'claude']), /Claude Code local capture: off/u);
  assert.equal(readJSON(settings).clients.claude.enabled, false);
  assert.deepEqual(readJSON(native).hooks, {});
  assert.deepEqual(fingerprint(target), db);
  assert.match(operator(f, capture('off')), /Claude Code local capture: off[\s\S]*Codex local capture: off/u);
  const before = [record, native, settings, target].map(fingerprint);
  const refused = operator(f, capture('on'), { code: 2 }).replace(/\s+/gu, ' ');
  assert.match(refused, /cannot turn capture back on.*config --local-capture off/u);
  const zh = launch(f, installer, [...capture('on'), '--client', 'claude', '--lang', 'zh']);
  assert.equal(zh.status, 2);
  assert.match(zh.stdout.replace(/\s+/gu, ''), /無法重新開啟擷取.*config--local-captureoff/u);
  assert.deepEqual([record, native, settings, target].map(fingerprint), before);
  assert.match(operator(f, setup), /Claude Code local capture: off/u);
  assert.deepEqual(readJSON(native).hooks, {});
  assert.deepEqual(readJSON(codexHooks).hooks, {});
  operator(f, purge);
  const fresh = offlineSetup(f)();
  assert.match(fresh, /Codex local capture: off/u);
  assert.doesNotMatch(fresh, /capture: on by default/u);
  assert.deepEqual(readJSON(codexHooks).hooks, {});
});

test('a lost capture journal records the choice and stops saving but cannot report off', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  const { maintenance } = activate(f);
  const journal = join(maintenance, 'capture-claude.json');
  const binding = join(f.root, 'capture/claude/core-' + readJSON(journal).generation, 'binding.json');
  assert.equal(readJSON(binding).phase, 'armed');
  unlinkSync(journal);
  const output = operator(f, capture('off'), { code: 2 });
  assert.doesNotMatch(output, /capture: off/u);
  // The choice is kept and nothing can save. Only the cleanup is incomplete.
  const { clients } = readJSON(join(f.root, 'capture-settings.json'));
  assert.deepEqual([clients.claude.enabled, clients.codex.enabled], [false, false]);
  assert.equal(readJSON(binding).phase, 'staged');
  operator(f, purge, { code: 2 });
  assert.ok(existsSync(maintenance));
});

test('preflight rejects directory config and a copied marker, and plain uninstall cannot confirm a purge', linux, async t => {
  const f = await legacyFixture(t);
  const { record, maintenance } = activate(f);
  const before = fingerprint(record);
  const npmrc = join(f.root, '.npmrc');
  mkdirSync(npmrc, { mode: 0o700 });
  operator(f, purge, { code: 2 });
  assert.deepEqual(fingerprint(record), before);
  renameSync(npmrc, join(f.parent, 'outside'));
  const saved = f.database + '.saved';
  renameSync(f.database, saved);
  file(f.database, readFileSync(saved));
  operator(f, purge, { code: 2 });
  assert.deepEqual(fingerprint(record), before);
  renameSync(saved, f.database);
  const preload = join(f.parent, 'interrupt-detach.mjs');
  file(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === ${JSON.stringify(record)}) throw new Error('interrupted');
    };
    syncBuiltinESMExports();
  `);
  operator(f, detach, { preload, code: 2 });
  assert.equal(readJSON(record).state, 'uninstalling');
  operator(f, ['uninstall', '--local', '--purge-config'], { code: 2 });
  assert.ok(existsSync(maintenance) && existsSync(f.database) && claude(f));
  const stop = join(f.parent, 'stop-detaching.mjs');
  file(stop, readFileSync(preload, 'utf8').replace("throw new Error('interrupted')", "process.kill(process.pid, 'SIGKILL')"));
  assert.equal(launch(f, installer, purge, { preload: stop }).signal, 'SIGKILL');
  assert.match(operator(f, ['status'], { code: 2 }), /uninstall --local --yes --purge-config/u);
  operator(f, purge);
});

for (const kind of ['marker', 'maintenance', 'listing']) {
  test('purge restores a replacement at the last rename of ' + kind, linux, async t => {
    const f = await legacyFixture(t);
    const { record, maintenance, target } = activate(f);
    const original = kind === 'marker' ? f.database : maintenance;
    const moved = join(f.parent, 'concurrent-restore');
    if (kind === 'marker') file(moved, readFileSync(target));
    else {
      mkdirSync(moved, { mode: 0o700 });
      file(join(moved, 'backup.sqlite'), readFileSync(target));
    }
    const replacement = kind === 'marker' ? moved : join(moved, 'backup.sqlite');
    const before = fingerprint(replacement);
    const preload = join(f.parent, 'swap.mjs');
    file(preload, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import cp from 'node:child_process';
      const spawn = cp.spawnSync;
      cp.spawnSync = (program, args, options) => {
        const from = args[3];
        if (from === ${JSON.stringify(original)}) {
          if (${kind !== 'listing'}) fs.renameSync(from, from + '.previous');
          fs.renameSync(${JSON.stringify(moved)}, from + ${JSON.stringify(kind === 'listing' ? '/backup' : '')});
        }
        return spawn(program, args, options);
      };
      syncBuiltinESMExports();
    `);
    assert.match(operator(f, purge, { preload, code: 2 }), /Open an issue/u);
    assert.deepEqual(fingerprint(kind === 'marker' ? original :
      join(original, kind === 'listing' ? 'backup' : '', 'backup.sqlite')), before);
    assert.ok(existsSync(record));
  });
}

test('kill after every quarantine rename, leaf unlink and directory removal, then resume the same purge', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  const { record, maintenance, target } = activate(f);
  file(join(f.root, '.npmrc'), 'audit=false');
  file(join(f.root, legacyProvenanceFile), '{}');
  file(join(maintenance, 'provider-consent.json'), '{}');
  const before = fingerprint(target);
  const preload = join(f.parent, 'kill-at-next-step.mjs');
  file(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import cp from 'node:child_process';
    const spawn = cp.spawnSync;
    cp.spawnSync = (program, args, options) => {
      const result = spawn(program, args, options);
      if (result.status === 0 && args[4]?.match?.(/[/][.](purging-|retained-capture-)/u)) process.kill(process.pid, 'SIGKILL');
      return result;
    };
    for (const method of ['unlink', 'rmdir']) {
      const original = fs[method];
      fs[method] = async (...args) => {
        const result = await original(...args);
        const path = args[0];
        if (path.includes('/.purging-') || path.includes('/.retained-capture-')) process.kill(process.pid, 'SIGKILL');
        return result;
      };
    }
    syncBuiltinESMExports();
  `);
  // Detach removes the launcher and its record before quarantine begins.
  const entries = readdirSync(maintenance);
  assert.deepEqual(entries.filter(name => name === 'launcher.json'), ['launcher.json']);
  const steps = 1 + 2 * 5 + entries.filter(name => name !== 'launcher.json').length;
  const ioError = join(f.parent, 'interrupt-unlink.mjs');
  file(ioError, readFileSync(preload, 'utf8').replaceAll("process.kill(process.pid, 'SIGKILL')",
    "throw Object.assign(new Error('interrupted'), { code: 'EIO' })"));
  for (let step = 0; step < steps; step++) {
    if (step === 3) {
      // A recoverable I/O error after a partial directory deletion also
      // unwinds the setup lock through finally, unlike a killed process.
      const output = operator(f, purge, { preload: ioError, code: 2 });
      assert.match(output, /uninstall --local --yes --purge-config/u);
      assert.ok(!existsSync(join(f.root, '.setup.lock')));
      continue;
    }
    const result = launch(f, installer, [...purge, '--lang', 'en'], { preload });
    assert.equal(result.signal, 'SIGKILL', step + ' ' + result.stdout + result.stderr);
    for (const args of [setup, ['status'], ['uninstall', '--local']]) {
      const message = operator(f, args, { code: 2 });
      assert.match(message, /uninstall --local --yes --purge-config/u);
      assert.doesNotMatch(message, /Open an issue/u);
    }
    assert.deepEqual(fingerprint(target), before);
  }
  const extra = join(f.root, 'unrecorded');
  file(extra, 'added during interruption');
  assert.match(operator(f, purge, { code: 2, preload }), /Open an issue/u);
  assert.equal(readFileSync(extra, 'utf8'), 'added during interruption');
  unlinkSync(extra);
  const finished = launch(f, installer, [...purge, '--lang', 'en'], { preload });
  assert.equal(finished.signal, null);
  assert.equal(finished.status, 0, finished.stdout + finished.stderr);
  assert.ok(!existsSync(record) && !existsSync(maintenance) && !existsSync(f.database));
  assert.match(operator(f, ['status']), /not installed/u);
  assert.deepEqual(fingerprint(target), before);
});

const find = 'find_memory_candidates', inspect = 'inspect_memory', context = 'read_memory_context';

function withReadTools(f, work, registration = claude(f)) {
  const { command, args: [entry, ...args] } = registration;
  assert.equal(realpathSync(command), process.execPath);
  return withStdio(entry, args, f.home, async (request, notify) => {
    assert.ok((await request('initialize', golden.exchanges.initialize.params)).result);
    notify('notifications/initialized');
    const names = (await request('tools/list', {})).result.tools.map(tool => tool.name);
    for (const name of [find, inspect, context]) assert.ok(names.includes(name), name);
    return work(async (name, args) => {
      const reply = await request('tools/call', { name, arguments: args });
      assert.equal(reply.error, undefined);
      return JSON.parse(reply.result.content[0].text);
    }, request);
  });
}

async function checkReads(tool, { id, content }, visible) {
  const query = { query: content, types: ['memory'], intent: 'current' };
  const candidates = await tool(find, query);
  const detail = await tool(inspect, { memoryId: id });
  const read = await tool(context, query);
  assert.ok(candidates.ok && read.ok);
  // Find returns references, so testing just its text would miss a leaked ID.
  assert.equal(candidates.value.items.some(item => item.ref.memoryId === id), visible);
  if (visible) assert.equal(detail.value.memory.content, content);
  else assert.equal(detail.error.code, 'memory_not_found');
  assert.equal(JSON.stringify(read.value.items).includes(content), visible);
  if (!visible) {
    for (const reply of [candidates, detail, read]) assert.ok(!JSON.stringify(reply).includes(content));
  }
}

function transcriptFixture(f) {
  const session = randomUUID();
  const transcript = join(f.home, '.claude/projects', session + '.jsonl');
  file(transcript, '');
  return {
    transcript, session,
    append(text) {
      appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
        timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text }] } }) + '\n');
    },
    hook(event) {
      // Re-read the actual registration after reinstall, keeping the file and session ID.
      const { hooks } = readJSON(join(f.home, '.claude/settings.json'));
      const commands = hooks[event].flatMap(group => group.hooks).filter(hook => hook.type === 'command');
      assert.equal(commands.length, 1);
      const input = JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: transcript });
      const result = launch(f, '-c', [commands[0].command], { node: '/bin/sh', input });
      assert.equal(result.status, 0, result.stderr);
    },
  };
}

function checkStoredText(database, forgotten, appended, { legacy } = {}) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    // Scan every stored column, including the local-plain-v1 bytes in raw_parts.
    const quote = name => '"' + name.replaceAll('"', '""') + '"';
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all();
    for (const { name } of tables) {
      const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(name);
      const match = columns.map(column => 'instr(CAST(' + quote(column.name) + ' AS TEXT), $text)').join(' OR ');
      const count = db.prepare('SELECT count(*) AS n FROM ' + quote(name) + ' WHERE ' + match);
      assert.equal(count.get({ $text: forgotten }).n, 0, 'forgotten text in ' + name);
    }
    if (appended === undefined) return;
    const captured = legacy
      ? db.prepare(`SELECT count(*) AS n FROM raw_parts
          WHERE saved=1 AND format='local-plain-v1' AND instr(CAST(sealed AS TEXT), ?)`)
      : db.prepare("SELECT count(*) AS n FROM cairn_raw_messages WHERE json_extract(content, '$') = ?");
    assert.equal(captured.get(appended).n, 1);
  } finally { db.close(); }
}

function checkNoConsent(root) {
  const entries = readdirSync(root, { recursive: true });
  assert.ok(entries.some(path => path.startsWith('.retained-capture-') && path.includes('/')));
  assert.deepEqual(entries.filter(path => path.split('/').at(-1) === 'provider-consent.json'), []);
}

async function checkMemoryOnlyConsent(f, legacy) {
  const script = join(f.parent, 'consent-prompt.mjs');
  file(script, `
    import { main } from ${JSON.stringify(new URL('../lib/setup.mjs', import.meta.url).href)};
    process.exitCode = await main(process.argv.slice(2), { interactive: true,
      async prompt(question) { console.log('QUESTION ' + question); return 'n'; } });
  `);
  const preload = join(f.parent, 'embedding-stub.mjs'), trace = join(f.parent, 'embeddings.jsonl');
  file(trace, '');
  file(preload, `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (url, options) => {
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ url, body: options.body }) + '\\n');
      const { input, model, dimensions } = JSON.parse(options.body);
      const embedding = [1, ...Array(dimensions - 1).fill(0)];
      return Response.json({ object: 'list', model, data: input.map((_, index) => ({ index, embedding })) });
    };
  `);
  const output = operator(f, setup, { entry: script, env: { OPENAI_API_KEY: providerFixture }, preload });
  assert.match(output, /QUESTION Agree\? \(y\/N\)/u);
  if (legacy) assert.match(output, /Local cutover verified/u);
  else assert.equal(readFileSync(trace, 'utf8'), '');
  // Declining card and query embeddings still records memory-only consent.
  const { ownerId, projectId, migration } = readJSON(join(f.root, 'installation.json'));
  const consent = join(f.root, '.cutover-' + migration.cutover.id, 'provider-consent.json');
  assert.deepEqual(readJSON(consent), { version: 1, owner: ownerId, project: projectId, profile: 'openai-baseline-v1' });
  if (legacy) assert.match(operator(f, confirm), /Local cutover active/u);
  const { args: [entry, , database] } = claude(f);
  const installed = { ...f, environment: f.env };
  buildInstalledDocumentCards(installed, entry);
  assert.ok(scalar(database, 'SELECT count(*) FROM cairn_document_cards') >= documentTopics.length);
  const content = 'The synthetic Selenite room holds a brass telescope.';
  await withInstalledMcp(installed, async tool => {
    assert.equal((await tool('remember_memory', { content })).ok, true);
    for (const name of [find, context]) {
      const cards = await tool(name, { query: documentTopics[0], types: ['card'], intent: 'current' });
      assert.ok(cards.ok && cards.value.items.some(item => item.ref.type === 'card'));
    }
  }, { key: providerFixture, preload });
  operator(f, ['daemon', 'stop', '--local']);
  const calls = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => {
    const { url, body } = JSON.parse(line);
    assert.equal(url, 'https://api.openai.com/v1/embeddings');
    return JSON.parse(body).input;
  });
  // The write embedder normalizes memory text to lowercase before dispatch.
  const memoryCalls = calls.filter(input => input.includes(content.toLowerCase()));
  const cardCalls = calls.filter(input => input.some(text => documentTopics.some(topic => text.toLowerCase().includes(topic.toLowerCase()))));
  assert.equal(cardCalls.length, 0);
  assert.equal(memoryCalls.length, 1);
  assert.deepEqual(calls, [[content.toLowerCase()]], 'no mixed batches, query embeddings or other sends');
  assert.equal(scalar(database, "SELECT count(*) FROM cairn_memories WHERE body ->> '$.embedding.model' = 'text-embedding-3-small'"), 1);
  assert.equal(scalar(database, 'SELECT count(*) FROM cairn_document_card_vectors'), 0);
}

test('forget survives purge and fresh setup, and the next upgrade asks again for consent', linux,
  t => checkForgetAfterPurge(t, { legacy: true }));
test('forget survives purge and one-run setup, and the current engine asks again for consent', linux,
  t => checkForgetAfterPurge(t, { legacy: false }));

async function checkForgetAfterPurge(t, { legacy }) {
  const f = await legacyFixture(t);
  operator(f, purge);
  const install = offlineSetup(f);
  install();
  const { target, maintenance } = activate(f);
  const descriptor = readJSON(join(f.root, 'installation.json'));
  const consent = join(maintenance, 'provider-consent.json');
  file(consent, JSON.stringify({ version: 2, owner: descriptor.ownerId, project: null, profile: 'openai-baseline-v2' }) + '\n');
  const marker = 'Jasper lanterns illuminate the staircase';
  const control = 'Beryl telescopes overlook the orchard';
  const session = transcriptFixture(f);
  session.hook('SessionStart');
  session.append(marker);
  session.hook('Stop');
  const original = fingerprint(session.transcript);
  assert.equal(scalar(target, "SELECT json_extract(content, '$') FROM cairn_raw_messages"), marker);
  const memories = await withReadTools(f, async tool => {
    const saved = [];
    for (const content of [marker, control]) {
      const result = await tool('remember_memory', { content });
      assert.equal(result.ok, true);
      const memory = { ...result.value.memory, content };
      saved.push(memory);
      await checkReads(tool, memory, true);
    }
    const [forgotten, kept] = saved;
    const args = { memoryId: forgotten.id, expectedRevision: forgotten.revision };
    assert.equal((await tool('forget_memory', args)).value.forgotten, true);
    await checkReads(tool, forgotten, false);
    await checkReads(tool, kept, true);
    return saved;
  });
  operator(f, ['daemon', 'stop', '--local']);
  for (const suffix of ['-wal', '-shm']) if (!existsSync(target + suffix)) file(target + suffix, 'synthetic companion');
  const kept = () => [target, target + '-wal', target + '-shm'].map(fingerprint);
  const before = kept();
  operator(f, purge);
  assert.deepEqual(kept(), before);
  checkNoConsent(f.root);
  if (legacy) install(setup, 0, fileURLToPath(new URL('./legacy-setup.mjs', import.meta.url)));
  else install();
  assert.deepEqual(kept(), before);
  assert.ok(!existsSync(consent));
  checkNoConsent(f.root);
  const fresh = await readDescriptor(f.root, { allowV2: !legacy });
  let database;
  if (legacy) {
    assert.ok(!readdirSync(f.root).some(name => name.startsWith('.cutover-')));
    assert.equal(fresh.version, 'cairn-local-installation-v1');
    assert.notEqual(fresh.database.path, target);
    database = fresh.database.path;
  } else {
    assert.equal(fresh.version, 'cairn-local-installation-v2');
    assert.equal(fresh.engine.id, (await readBundledCoreLocal()).engineId);
    const active = await installedCutoverState(f.root, fresh);
    assert.equal(active.state, 'active');
    assert.notEqual(active.cutover.attemptId, descriptor.migration.cutover.attemptId);
    assert.ok(!existsSync(maintenance));
    database = claude(f).args[2];
    assert.equal(database, active.target);
    assert.notEqual(database, target);
  }
  assert.deepEqual(fingerprint(session.transcript), original);
  const appended = 'Synthetic onyx after reinstall';
  session.hook('SessionStart');
  session.append(appended);
  session.hook('Stop');
  checkStoredText(database, marker, appended, { legacy });
  await withReadTools(f, async tool => {
    for (const memory of memories) await checkReads(tool, memory, false);
  });
  operator(f, ['daemon', 'stop', '--local']);
  assert.deepEqual(kept(), before);
  await checkMemoryOnlyConsent(f, legacy);
  assert.deepEqual(kept(), before);
}

test('an engine-shaped file and a preference cannot authorize moving unrelated capture data', linux, async t => {
  const f = await legacyFixture(t);
  const { engine, node } = readJSON(join(f.root, 'installation.json'));
  operator(f, purge);
  mkdirSync(join(f.root, 'engine'), { mode: 0o700 });
  file(join(f.root, 'engine', 'core-local-v1-' + 'a'.repeat(64)), 'not an engine');
  file(join(f.root, 'capture-settings.json'), JSON.stringify({ version: 1, clients: {
    claude: { enabled: true, noticed: true, engineId: engine.id, node },
  } }));
  for (const name of ['capture/other-project', 'capture-usage']) {
    const path = join(f.root, name);
    mkdirSync(path, { mode: 0o700, recursive: true });
    file(join(path, 'private'), 'unrelated');
  }
  operator(f, setup, { code: 2 });
  assert.ok(existsSync(join(f.root, 'capture/other-project/private')));
  assert.ok(existsSync(join(f.root, 'capture-usage/private')));
  assert.ok(!readdirSync(f.root).some(name => name.startsWith('.retained-capture-')));
});

for (const collision of ['quarantine', 'rollback']) {
  test('a competing restore at ' + collision + ' preserves both files', linux, async t => {
    const f = await legacyFixture(t);
    const { target } = activate(f);
    const first = join(f.parent, 'first'), second = join(f.parent, 'second');
    file(first, readFileSync(target));
    file(second, 'concurrent second restore');
    const a = fingerprint(first), b = fingerprint(second);
    const preload = join(f.parent, 'collide.mjs');
    file(preload, `
      import fs from 'node:fs';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const spawn = cp.spawnSync, link = fs.promises.link;
      const path = ${JSON.stringify(f.database)}, second = ${JSON.stringify(second)};
      cp.spawnSync = (program, args, options) => {
        if (args[3] === path && args[4].includes('/.purging-')) {
          fs.renameSync(${JSON.stringify(first)}, path);
          if (${collision === 'quarantine'}) fs.renameSync(second, args[4]);
        }
        return spawn(program, args, options);
      };
      fs.promises.link = async (from, to) => {
        if (to === path) fs.renameSync(second, path);
        return link(from, to);
      };
      syncBuiltinESMExports();
    `);
    assert.match(operator(f, purge, { preload, code: 2 }), /Open an issue/u);
    const { pending } = readJSON(join(f.root, 'purged.json'));
    const moved = join(dirname(f.database), '.purging-' + pending.nonce + '-1');
    assert.deepEqual([fingerprint(f.database), fingerprint(moved)], collision === 'rollback' ? [b, a] : [a, b]);
  });
}

for (const window of ['final write', 'abandoned lock']) {
  test('SIGKILL during ' + window + ' permits an identical purge retry', linux, async t => {
    const f = await legacyFixture(t);
    const { target, record } = activate(f);
    const before = fingerprint(target), receipt = join(f.root, 'purged.json');
    const preload = join(f.parent, 'kill-publication.mjs');
    file(preload, `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.rename;
      fs.rename = async (from, to) => {
        if (to === ${JSON.stringify(receipt)} && !JSON.parse(await fs.readFile(from)).pending)
          process.kill(process.pid, 'SIGKILL');
        await rename(from, to);
        if (to.includes('/.setup.lock.abandoned-')) process.kill(process.pid, 'SIGKILL');
      };
      syncBuiltinESMExports();
    `);
    const kill = () => assert.equal(launch(f, installer, purge, { preload }).signal, 'SIGKILL');
    kill();
    assert.ok(!existsSync(record) && readJSON(receipt).pending);
    const artifact = readdirSync(f.root).find(name => name.startsWith('purged.json.tmp-'));
    assert.ok(artifact && !readJSON(join(f.root, artifact)).pending);
    if (window === 'abandoned lock') {
      kill();
      assert.ok(readdirSync(f.root).some(name => name.startsWith('.setup.lock.abandoned-')));
      assert.ok(!existsSync(join(f.root, '.setup.lock')));
    }
    assert.match(operator(f, purge), /Local memory detached/u);
    assert.ok(!readJSON(receipt).pending);
    assert.deepEqual(fingerprint(target), before);
    assert.match(operator(f, ['status']), /not installed/u);
    const publicFile = 'purged.json.tmp-1-' + randomUUID();
    for (const name of [artifact + '.other', '.setup.lock.abandoned-123', publicFile]) {
      const path = join(f.root, name);
      file(path, 'unrelated');
      if (name === publicFile) chmodSync(path, 0o644);
      operator(f, purge, { code: 2 });
      assert.equal(readFileSync(path, 'utf8'), 'unrelated');
      unlinkSync(path);
    }
  });
}

async function retainedFixture(t) {
  const f = await legacyFixture(t, { capture: true });
  const { target } = activate(f);
  for (const suffix of ['-wal', '-shm']) if (!existsSync(target + suffix)) file(target + suffix, 'companion');
  const backup = join(f.root, 'backups', randomUUID());
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  file(join(backup, 'store.sqlite'), 'old data');
  const output = operator(f, purge);
  const { retained } = readJSON(join(f.root, 'purged.json')).stores[0];
  const items = { store: target, wal: target + '-wal', shm: target + '-shm', backup, retained };
  for (const path of Object.values(items)) assert.ok(output.includes('"' + path + '"'));
  return { f, items, install: offlineSetup(f) };
}

for (const item of ['store', 'wal', 'shm', 'backup', 'retained']) {
  test('deleting the historical ' + item + ' after reinstall permits status, detach and setup', linux, async t => {
    const { f, items, install } = await retainedFixture(t);
    install();
    rmSync(items[item], { recursive: true });
    assert.doesNotMatch(operator(f, ['status']), /Open an issue|recovery/iu);
    assert.match(operator(f, detach), /Local memory detached/u);
    assert.equal(claude(f), undefined);
    assert.doesNotMatch(install(), /Open an issue|recovery/iu);
    assert.ok(claude(f));
    const receipt = operator(f, purge);
    assert.ok(!receipt.includes('"' + items[item] + '"'));
    assert.match(operator(f, ['status']), /not installed/u);
  });
}

test('deleted data disappears from both languages before reinstall without relaxing other checks', linux, async t => {
  const { f, items, install } = await retainedFixture(t);
  for (const path of Object.values(items)) {
    rmSync(path, { recursive: true });
    for (const args of [['status'], ['uninstall', '--local']]) {
      for (const lang of ['en', 'zh']) {
        const result = launch(f, installer, [...args, '--lang', lang]);
        assert.equal(result.status, 0, result.stdout);
        assert.ok(!result.stdout.includes('"' + path + '"'));
        assert.doesNotMatch(result.stdout, /Memory data is kept|still on this computer|記憶資料會保留|記憶仍在/u);
      }
    }
  }
  const unknown = join(f.root, 'unexpected');
  file(unknown, 'unrelated');
  const refusal = operator(f, setup, { code: 2 });
  assert.match(refusal, /Open an issue/u);
  assert.doesNotMatch(refusal, /still on this computer|Don't delete/u);
  unlinkSync(unknown);
  install();
  assert.ok(claude(f));
});

// Pin both the current outcome and the content boundary of deferred findings.
async function privateFixture(t) {
  const f = await legacyFixture(t, { capture: true });
  const active = activate(f);
  const memory = 'Cobalt whistles beside the observatory';
  const raw = 'Violet bicycle on the western footbridge';
  const session = transcriptFixture(f);
  session.hook('SessionStart');
  session.append(raw);
  session.hook('Stop');
  assert.equal(scalar(active.target, "SELECT json_extract(content, '$') FROM cairn_raw_messages"), raw);
  await withReadTools(f, async tool => {
    const saved = await tool('remember_memory', { content: memory });
    assert.ok(saved.ok);
    await checkReads(tool, { id: saved.value.memory.id, content: memory }, true);
  });
  operator(f, ['daemon', 'stop', '--local']);
  const receipt = join(f.root, 'purged.json');
  function checkOutput(result) {
    const text = [result.stdout, result.stderr, existsSync(receipt) ? readFileSync(receipt, 'utf8') : ''].join('\n');
    for (const marker of [memory, raw]) assert.ok(!text.replace(/\s+/gu, ' ').includes(marker));
  }
  function run(args, code, options) {
    const result = launch(f, installer, [...args, '--lang', 'en'], options);
    checkOutput(result);
    assert.equal(result.status, code, result.stdout + result.stderr);
    return result.stdout;
  }
  return { ...active, f, receipt, run, checkOutput, session };
}

test('deferred #3: stale lock recovery racing a live successor does not print stored content', linux, async t => {
  const { f, run, target } = await privateFixture(t);
  const lock = join(f.root, '.setup.lock'), before = fingerprint(target);
  file(lock, JSON.stringify({ purge: true, pid: 2147483647, child: null }));
  const preload = join(f.parent, 'successor.mjs');
  file(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      if (to.includes('/.setup.lock.abandoned-')) {
        fs.renameSync(from, from + '.old');
        fs.writeFileSync(from, JSON.stringify({ purge: true, pid: process.ppid, child: null }), { mode: 0o600 });
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  run(purge, 2, { preload });
  assert.equal(readJSON(lock).pid, process.pid);
  assert.deepEqual(fingerprint(target), before);
});

test('deferred #4: an inventoried unrelated default database discloses no content in status or setup preview', linux, async t => {
  const { f, run, receipt, target } = await privateFixture(t);
  run(purge, 0);
  const data = join(f.root, 'data'), path = join(data, 'memory.sqlite');
  mkdirSync(data, { recursive: true, mode: 0o700 });
  file(path, readFileSync(target));
  const id = path => {
    const info = lstatSync(path, { bigint: true });
    return info.dev + ':' + info.ino;
  };
  const record = readJSON(receipt);
  record.entries = record.entries.filter(([name]) => name !== 'data');
  record.entries.push(['data', id(data), [['memory.sqlite', id(path)]]]);
  record.entries.sort(([a], [b]) => a < b ? -1 : 1);
  writeFileSync(receipt, JSON.stringify(record));
  const before = fingerprint(path);
  run(['status'], 0);
  run([...setup, '--dry-run'], 0);
  assert.deepEqual(fingerprint(path), before);
});

test('deferred #7: withdrawal during a pending purge and its refused retry do not expose content', linux, async t => {
  const { f, run, receipt, maintenance, record, target, checkOutput } = await privateFixture(t);
  const consent = join(maintenance, 'provider-consent.json');
  file(consent, JSON.stringify({ version: 2, owner: readJSON(record).ownerId, project: null, profile: 'openai-baseline-v2' }));
  const before = fingerprint(target);
  const preload = join(f.parent, 'stop-pending.mjs');
  file(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === ${JSON.stringify(receipt)}) process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
  `);
  const killed = launch(f, installer, purge, { preload });
  assert.equal(killed.signal, 'SIGKILL');
  checkOutput(killed);
  assert.ok(readJSON(receipt).pending);
  run([...setup, '--withdraw-card-embeddings'], 0);
  assert.ok(!existsSync(consent));
  run(purge, 2);
  assert.deepEqual(fingerprint(target), before);
});

test('deferred #8: a copied marker without historical proof does not disclose retained content', linux, async t => {
  const { f, maintenance, target, run } = await privateFixture(t);
  const before = fingerprint(target);
  const activation = join(maintenance, 'activation.json');
  const original = readFileSync(activation, 'utf8');
  const receipt = JSON.parse(original);
  unlinkSync(join(maintenance, 'retired-marker.json'));
  renameSync(f.database, f.database + '.original');
  const marker = readFileSync(f.database + '.original');
  function copyMarker() {
    file(f.database, marker);
    const { dev, ino } = lstatSync(f.database, { bigint: true });
    return dev + ':' + ino;
  }
  let copy = copyMarker();
  if (copy === receipt.source) {
    // Keep the reused SQLite inode allocated so the next copy must differ.
    renameSync(f.database, f.database + '.collision');
    copy = copyMarker();
  }
  assert.notEqual(copy, receipt.source);

  // Model inode reuse deterministically, then restore the real retirement record.
  writeFileSync(activation, JSON.stringify({ ...receipt, source: copy }) + '\n');
  assert.match(run(purge, 2), /\blocal_recovery_required\b/u);
  writeFileSync(activation, original);
  run(purge, 0);
  run(['status'], 0);
  assert.deepEqual(fingerprint(target), before);
});

test('deferred #9: an old hook after the first off cannot expose or append conversation text', linux, async t => {
  const { f, maintenance, target, run, checkOutput, session } = await privateFixture(t);
  const { generation } = readJSON(join(maintenance, 'capture-claude.json'));
  const binding = join(f.root, 'capture/claude/core-' + generation, 'binding.json');
  const { command } = readJSON(join(f.home, '.claude/settings.json')).hooks.Stop[0].hooks[0];
  assert.equal(readJSON(binding).phase, 'armed');
  run(capture('off'), 0);
  assert.equal(readJSON(binding).phase, 'staged');
  const appended = 'Amber canoe after disabling capture';
  session.append(appended);
  const input = JSON.stringify({ hook_event_name: 'Stop', session_id: session.session, transcript_path: session.transcript });
  const result = launch(f, '-c', [command], { node: '/bin/sh', input });
  assert.equal(result.status, 0);
  checkOutput(result);
  assert.ok(!(result.stdout + result.stderr).includes(appended));
  assert.equal(scalar(target, 'SELECT count(*) FROM cairn_raw_messages'), 1);
});

test('maintenance rollback cannot replace an empty directory restored at the public name', linux, async t => {
  const f = await legacyFixture(t);
  const { maintenance } = activate(f);
  const inode = lstatSync(maintenance).ino;
  const other = join(f.parent, 'empty');
  mkdirSync(other, { mode: 0o700 });
  const restored = lstatSync(other).ino;
  const preload = join(f.parent, 'directory-collision.mjs');
  file(preload, `
    import fs from 'node:fs';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawnSync, dir = ${JSON.stringify(maintenance)};
    cp.spawnSync = (program, args, options) => {
      if (args[3] === dir) fs.writeFileSync(dir + '/unexpected', 'restore', { mode: 0o600 });
      if (args[4] === dir) fs.renameSync(${JSON.stringify(other)}, dir);
      return spawn(program, args, options);
    };
    syncBuiltinESMExports();
  `);
  assert.match(operator(f, purge, { preload, code: 2 }), /Open an issue/u);
  const { pending } = readJSON(join(f.root, 'purged.json'));
  const moved = join(f.root, '.purging-' + pending.nonce + '-0');
  assert.equal(lstatSync(maintenance).ino, restored);
  assert.equal(lstatSync(moved).ino, inode);
  assert.equal(readFileSync(join(moved, 'unexpected'), 'utf8'), 'restore');
});

// Pin a snapshot before the commit. The last connection is read-only so
// closing it after purge leaves the WAL for crash recovery.
function pinSnapshot(database) {
  const writer = new DatabaseSync(database);
  try {
    // The server that just stopped can still hold a read for a moment.
    writer.exec('PRAGMA busy_timeout=5000');
    assert.equal(writer.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal');
    assert.equal(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
  } finally { writer.close(); }
  const reader = new DatabaseSync(database, { readOnly: true });
  reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
  return reader;
}

async function purgeWithWal(f, database, commit) {
  let reader;
  try {
    await commit(() => { reader = pinSnapshot(database); });
    const output = operator(f, purge);
    for (const suffix of ['', '-wal', '-shm']) assert.ok(output.includes('"' + database + suffix + '"'));
  } finally { reader?.close(); }
}

function checkWalRefusal(f, database, attempt, verify) {
  const saved = join(f.parent, 'saved-main.sqlite');
  renameSync(database, saved);
  const companions = [database + '-wal', database + '-shm'];
  const fingerprints = () => companions.map(path => [...fingerprint(path), lstatSync(path, { bigint: true }).size]);
  const before = fingerprints();
  const status = operator(f, ['status']);
  assert.ok(!status.includes('"' + database + '"'));
  for (const path of companions) assert.ok(status.includes('"' + path + '"'));
  function recover(name, wal) {
    const copy = join(f.parent, name + '.sqlite');
    copyFileSync(saved, copy);
    if (wal) copyFileSync(database + '-wal', copy + '-wal');
    const db = new DatabaseSync(copy);
    try { verify(db, wal); } finally { db.close(); }
  }
  recover('main-alone', false);
  recover('before', true);
  const descriptor = join(f.root, 'installation.json');
  const client = join(f.home, '.claude.json');
  const config = fingerprint(client);
  assert.equal(claude(f), undefined);
  assert.ok(!existsSync(descriptor));
  assert.match(attempt(), /A previous installation used this location, so setup will not reuse it\./u);
  assert.equal(claude(f), undefined);
  assert.deepEqual(fingerprint(client), config);
  assert.ok(!existsSync(descriptor));
  assert.ok(!existsSync(database));
  assert.deepEqual(fingerprints(), before);
  recover('after', true);
  renameSync(saved, database);
}

for (const route of ['external --db', 'subsequent v1 default']) {
  test('missing main with recoverable WAL refuses ' + route, linux, async t => {
    const f = await legacyFixture(t);
    const install = offlineSetup(f);
    const { target } = activate(f);
    const external = route === 'external --db';
    const database = external ? target : join(f.root, 'data/memory.sqlite');
    if (!external) {
      operator(f, purge);
      install();
      const descriptor = await readDescriptor(f.root);
      assert.equal(descriptor.version, 'cairn-local-installation-v1');
      assert.equal(descriptor.database.path, database);
    }
    const marker = randomUUID();
    await purgeWithWal(f, database, pin => {
      pin();
      const db = new DatabaseSync(database);
      try {
        db.exec('CREATE TABLE wal_probe (marker TEXT)');
        db.prepare('INSERT INTO wal_probe VALUES (?)').run(marker);
      } finally { db.close(); }
    });
    const args = external ? [...setup, '--db', database] : setup;
    checkWalRefusal(f, database, () => install(args, 2), (db, wal) => {
      if (wal) assert.equal(db.prepare('SELECT marker FROM wal_probe').get().marker, marker);
      else assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='wal_probe'").get(), undefined);
    });
  });
}

test('missing main with recoverable WAL preserves a WAL-only forget', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  const install = offlineSetup(f);
  const { target } = activate(f);
  const registration = claude(f);
  const content = 'Tangerine kayaks circle the glacial lagoon';
  const control = 'Silver windmills overlook the vineyard';
  let memory, survivor;
  await purgeWithWal(f, target, async pin => {
    await withReadTools(f, async (tool, request) => {
      const original = await tool('remember_memory', { content });
      memory = { ...original.value.memory, content };
      await checkReads(tool, memory, true);
      pin();
      const saved = await tool('remember_memory', { content: control });
      survivor = { ...saved.value.memory, content: control };
      // The pinned reader blocks the host's post-commit TRUNCATE. Verify the
      // committed deletion on independent copies regardless of the RPC error.
      const reply = await request('tools/call', { name: 'forget_memory',
        arguments: { memoryId: memory.id, expectedRevision: memory.revision } });
      if (reply.error) assert.equal(reply.error.code, -32603);
      else assert.equal(JSON.parse(reply.result.content[0].text).value.forgotten, true);
    });
    operator(f, ['daemon', 'stop', '--local']);
  });
  checkWalRefusal(f, target, () => install([...setup, '--db', target], 2), (db, wal) => {
    const row = db.prepare("SELECT deleted, body, body ->> '$.text' AS text FROM cairn_memories WHERE id=?");
    const original = row.get(memory.id);
    assert.equal(original.deleted, wal ? 1 : 0);
    if (wal) assert.equal(original.body, null);
    else assert.equal(original.text, content);
    assert.equal(row.get(survivor.id)?.text, wal ? control : undefined);
  });
  // Purge removes managed authority. Use the standalone engine with the same
  // serving path and owner, without creating a replacement registration.
  registration.args[0] = fileURLToPath(new URL('../../../packaging/core-local/cli.mjs', import.meta.url));
  await withReadTools(f, async tool => {
    await checkReads(tool, memory, false);
    await checkReads(tool, survivor, true);
  }, registration);
  checkStoredText(target, content);
});
