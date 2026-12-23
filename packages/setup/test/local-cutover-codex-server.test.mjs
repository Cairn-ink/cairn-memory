// Codex runs its conversations in a background server, which has its own copy
// of the program. The hooks see that copy, not the command on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { installedCutoverState } from '../lib/local-cutover-command.mjs';
import { executableFor, readDescriptor } from '../lib/local-descriptor.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';
import { confirm, installer as sourceInstaller, linux, readJSON, setup } from './local-cutover-fix-support.mjs';

const installer = process.env.CAIRN_SETUP_TEST_PACKAGE
  ? join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'bin/memory.mjs') : sourceInstaller;
const formatEvidence = fileURLToPath(new URL('../../../integrations/codex/test/fixtures/', import.meta.url));
const repo = fileURLToPath(new URL('../../../', import.meta.url));
// Where a first setup finishes the upgrade in one run, this entry stops before it.
const legacySetup = fileURLToPath(new URL('./legacy-setup.mjs', import.meta.url));
const previousEngine = existsSync(legacySetup) ? legacySetup : installer;
// One command can install two engines. Allow for a busy machine.
const slow = { ...linux, timeout: 600000 };
const run = (f, args, entry = installer) => {
  assertFixtureClients(f.env, f.parent);
  const { error, status, stdout, stderr } = spawnSync(process.execPath, ['--import', f.preload, entry, ...args, '--lang', 'en'],
    { env: f.env, cwd: f.parent, encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL' });
  assert.ifError(error);
  return { status, output: stdout + stderr };
};
// Presses Ctrl-C when the command says that it waits.
const interrupted = async (f, args, when = 'to finish saving the current message') => {
  assertFixtureClients(f.env, f.parent);
  const child = spawn(process.execPath, ['--import', f.preload, installer, ...args, '--lang', 'en'],
    { env: f.env, cwd: f.parent, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000, killSignal: 'SIGKILL' });
  let output = '', pressed;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', text => {
    output += text;
    if (pressed || !output.includes(when)) return;
    pressed = performance.now();
    child.kill('SIGINT');
  });
  const [status] = await once(child, 'close');
  return { status, output, seconds: (performance.now() - pressed) / 1000 };
};
// Another process keeps the lock of this tool for so many seconds, or until the command has ended.
const whileSaving = async (f, client, seconds, command) => {
  const hook = spawn(process.execPath, ['--input-type=module', '-e', `
    const { stateLock } = await import(${JSON.stringify(pathToFileURL(join(repo, 'integrations/client/state-lock.mjs')).href)});
    await stateLock(${JSON.stringify(join(f.root, 'capture', client, '.setup.lock'))}, () => new Promise(resolve => {
      process.stdout.write('saving');
      ${seconds ? `setTimeout(resolve, ${seconds * 1000})` : "process.stdin.on('end', resolve).resume()"};
    }));`], { env: f.env, stdio: ['pipe', 'pipe', 'inherit'] });
  const finished = once(hook, 'exit');
  try {
    assert.equal(String(await Promise.race([once(hook.stdout, 'data'), finished])), 'saving');
    return await command();
  } finally {
    hook.stdin.end();
    assert.deepEqual(await finished, [0, null]);
  }
};
const ok = (f, args) => {
  const { status, output } = run(f, args);
  assert.equal(status, 0, output);
  return output;
};
const descriptor = f => readDescriptor(f.root, { allowV2: true });
const config = f => join(f.root, 'capture-support/codex/installation.json');
const changedFormat = /Codex\s+changed\s+its\s+format\.\s+Saving\s+is\s+paused\s+until\s+Cairn\s+is\s+updated\./u;
const unsaved = clients => new RegExp(`^${clients} conversations are not saved until the upgrade is\\s+finished\\.$`, 'mu');

// An unknown format lacks something that is read.
function program(f, version, { known = true } = {}) {
  const state = join(f.parent, 'codex-' + version + (known ? '' : '-changed') + '.json');
  writeFileSync(state, JSON.stringify({ version, formatEvidence, changedFormat: !known }));
  const evidence = readJSON(join(formatEvidence, 'binary-' + version, 'format.json'));
  return '#!' + process.execPath + '\n' + fixtureBinaryGuard(f.parent) +
    'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
    readFileSync(new URL('./fake-codex.mjs', import.meta.url), 'utf8') +
    '\n/*\n' + Object.values(evidence.hooks).map(value => JSON.stringify(value, null, 2)).join('\n') +
    '\n' + SERDE_MARKERS.join('\n') + '\n*/\n';
}

// The previous engine's pinned packages come from this checkout and the current
// engine needs none, so these tests run without an npm cache.
function stagePreviousEngine(parent) {
  const stage = join(parent, 'stage-previous-engine.mjs'), preload = join(parent, 'use-stage.mjs');
  writeFileSync(stage, `
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
const [app, archive] = process.argv.slice(2), modules = join(app, 'node_modules');
mkdirSync(modules, { recursive: true });
execFileSync('/usr/bin/tar', ['-xzf', archive, '-C', modules], { env: { PATH: '/usr/bin:/bin' } });
renameSync(join(modules, 'package'), join(modules, 'cairn-memory-local-preview'));
for (const [adapter, names] of [['mcp', ['@modelcontextprotocol/core', '@modelcontextprotocol/server', 'zod']],
  ['openai', ['tiktoken']]]) {
  for (const name of names) cpSync(join(${JSON.stringify(repo)}, 'adapters', adapter, 'node_modules', name),
    join(modules, name), { recursive: true });
}
`);
  writeFileSync(preload, `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { spawn } = cp;
cp.spawn = (program, args, options) => program === 'npm' && /\\/cairn-memory-local-preview-[^/]+\\.tgz$/u.test(args.at(-1) ?? '')
  ? spawn(process.execPath, [${JSON.stringify(stage)}, args[args.indexOf('--prefix') + 1], args.at(-1)], options)
  : spawn(program, args, options);
syncBuiltinESMExports();
`);
  return preload;
}

function fixture(t, { claude = false } = {}) {
  const { path: parent } = createTestWorkspace(t, { prefix: 'codex-server-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin'), root = join(home, '.cairn-memory');
  for (const path of [home, bin]) mkdirSync(path, { mode: 0o700 });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), TMPDIR: parent, PATH: bin, LANG: 'C.UTF-8',
    CAIRN_SETUP_NPM_OFFLINE: '1' };
  if (process.env.CAIRN_SETUP_NPM_CACHE) env.CAIRN_SETUP_NPM_CACHE = process.env.CAIRN_SETUP_NPM_CACHE;
  const f = { home, root, parent, env, command: join(bin, 'codex'), preload: stagePreviousEngine(parent) };
  writeFileSync(f.command, program(f, '0.162.0'), { mode: 0o700 });
  if (claude) {
    const state = join(parent, 'claude.json');
    writeFileSync(state, '{}');
    writeFileSync(join(bin, 'claude'), '#!' + process.execPath + '\n' + fixtureBinaryGuard(parent) +
      'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
      readFileSync(new URL('./fake-claude.mjs', import.meta.url), 'utf8'), { mode: 0o700 });
  }
  assertFixtureClients(env, parent);
  return f;
}

// Each release is a new copy. Codex moves the link when it updates itself.
function startServer(f, release, version, options) {
  const packages = join(f.env.CODEX_HOME, 'packages/app-server-daemon');
  const path = join(packages, 'releases', release, 'bin/codex'), link = join(packages, 'current');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, program(f, version, options), { mode: 0o700 });
  if (existsSync(link)) unlinkSync(link);
  symlinkSync(join('releases', release), link);
  return path;
}

// The verdict that the installed hook reads for this copy of the program.
async function hookSees(f, binaryPath) {
  const { migration: { targetEngineId } } = await descriptor(f);
  const hook = await import(pathToFileURL(join(dirname(executableFor(f.root, targetEngineId)), 'capture-codex-qualification.mjs')));
  const host = { binaryPath, identity: await hook.binaryIdentity(binaryPath), kind: 'app-server' };
  return (await hook.cachedQualification(config(f), host)).status;
}

async function currentEngine(f) {
  for (const args of [setup, setup, confirm]) {
    const installed = await descriptor(f).catch(() => null);
    if (installed?.migration && (await installedCutoverState(f.root, installed)).state === 'active') return;
    ok(f, args);
  }
}

// Make the engine that the first setup recorded accept only listed formats, as
// earlier releases did, and know every one except the one of this copy.
// Returns the check that its own hook would do.
async function olderEngine(f, copy) {
  const { engineId } = readJSON(join(f.root, 'capture-settings.json')).clients.codex;
  const file = join(dirname(dirname(executableFor(f.root, engineId))), 'integrations/codex/qualification.mjs');
  const { binaryIdentity, qualifyBinary } = await import(pathToFileURL(file));
  const host = async (binaryPath, kind) => ({ binaryPath, identity: await binaryIdentity(binaryPath), kind });
  const { fingerprint } = await qualifyBinary(config(f), await host(copy, 'cli'), { cache: false });
  let source = readFileSync(file, 'utf8');
  for (const [now, before] of [[`  '${fingerprint}',\n`, ''], ['  fingerprint({ revision: 3, needs: neededFields() }),\n', ''],
    ['accepted=readable(result.evidence,result.version);', 'accepted=KNOWN_FORMATS.includes(digest);']]) {
    assert.equal(source.split(now).length, 2, now);
    source = source.replace(now, before);
  }
  writeFileSync(file, source);
  const older = await import(pathToFileURL(file) + '?older');
  assert.ok(!older.KNOWN_FORMATS.includes(fingerprint));
  return async (path, kind, expected) => {
    const observed = await host(path, kind);
    await older.observeHost(config(f), observed);
    assert.equal((await older.qualifyBinary(config(f), observed)).status, expected);
  };
}

test('setup checks the server that runs Codex conversations, and its next version', slow, async t => {
  const f = fixture(t);
  const first = startServer(f, 'first', '0.162.0');
  await currentEngine(f);
  assert.equal(await hookSees(f, first), 'qualified');

  const second = startServer(f, 'second', '0.167.2');
  assert.equal(await hookSees(f, second), 'pending');
  assert.match(ok(f, setup), /Codex format qualification: qualified/u);
  assert.equal(await hookSees(f, second), 'qualified');

  const unknown = startServer(f, 'third', '0.167.2', { known: false });
  const { status, output } = run(f, setup);
  assert.equal(status, 2, output);
  assert.match(output, changedFormat);
  assert.equal(await hookSees(f, unknown), 'changed');
});

test('the current engine gets verdicts from the current list when the first setup used an older one', slow, async t => {
  const f = fixture(t);
  startServer(f, 'first', '0.162.0');
  await currentEngine(f);
  const server = startServer(f, 'second', '0.167.2');
  const check = await olderEngine(f, server);
  await check(f.command, 'cli', 'qualified');
  await check(server, 'app-server', 'changed');
  assert.equal(await hookSees(f, server), 'pending');
  assert.match(ok(f, setup), /Codex format qualification: qualified/u);
  for (const path of [f.command, server]) assert.equal(await hookSees(f, path), 'qualified');
});

test('an engine that knows fewer Codex formats is upgraded, then Codex is checked again', slow, async t => {
  const f = fixture(t);
  // The unknown format keeps the previous engine installed.
  startServer(f, 'first', '0.162.0', { known: false });
  assert.match(run(f, setup).output, /Codex format qualification: failed \(format_changed\)/u);
  assert.equal((await descriptor(f)).version, 'cairn-local-installation-v1');
  const server = startServer(f, 'second', '0.167.2');
  const check = await olderEngine(f, server);
  await check(f.command, 'cli', 'qualified');
  await check(server, 'app-server', 'changed');
  const store = new DatabaseSync(join(f.root, 'data/memory.sqlite'));
  store.exec('BEGIN EXCLUSIVE');
  const refused = run(f, setup);
  store.close();
  assert.equal(refused.status, 2, refused.output);
  assert.match(refused.output, unsaved('Codex'));
  for (const args of [setup, ['status'], ['local-cutover', '--abort']]) assert.match(ok(f, args), unsaved('Codex'));
  assert.match(ok(f, setup), /Local cutover verified/u);
  const output = ok(f, confirm);
  assert.match(output, /Local cutover active/u);
  assert.doesNotMatch(output, /Codex/u);
  for (const path of [f.command, server]) assert.equal(await hookSees(f, path), 'qualified');
  assert.doesNotMatch(run(f, ['local-cutover', '--abort']).output, /not saved/u);
});

test('an engine that knows fewer Codex formats is upgraded when only the command was updated', slow, async t => {
  const f = fixture(t), next = join(f.parent, 'next-codex');
  assert.equal(run(f, setup, previousEngine).status, 0);
  writeFileSync(next, program(f, '0.167.2'), { mode: 0o700 });
  const check = await olderEngine(f, next);
  await check(f.command, 'cli', 'qualified');
  renameSync(next, f.command);
  await check(f.command, 'cli', 'changed');
  assert.match(ok(f, setup), /Local cutover verified/u);
});

for (const known of [true, false]) test(`an unknown server format does not stop the upgrade when the command is ${known ? 'known' : 'unknown'}`, slow, async t => {
  const f = fixture(t);
  writeFileSync(f.command, program(f, '0.162.0', { known }), { mode: 0o700 });
  startServer(f, 'first', '0.162.0', { known: false });
  run(f, setup);
  assert.match(ok(f, setup), /Local cutover verified/u);
  const output = ok(f, confirm);
  assert.match(output, /Local cutover active/u);
  assert.match(output, /Codex local capture: blocked \(qualification_required\)/u);
  assert.match(output, changedFormat);
});

test('a tool whose hooks could not be installed gets them before the upgrade', slow, async t => {
  const f = fixture(t, { claude: true }), settings = join(f.home, '.claude/settings.json');
  startServer(f, 'first', '0.162.0');
  mkdirSync(dirname(settings), { mode: 0o700 });
  writeFileSync(settings, '{ "hooks":\n', { mode: 0o600 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { status, output } = run(f, setup);
    assert.equal(status, 2, output);
    assert.match(output, /Claude Code: conversation saving is OFF/u);
    assert.equal((await descriptor(f)).version, 'cairn-local-installation-v1');
  }
  writeFileSync(settings, '{}\n');
  assert.match(ok(f, setup), /Next: run setup --local again\. It starts the upgrade/u);
  assert.equal(readJSON(join(f.root, 'capture/claude/installation.json')).phase, 'active');
  assert.match(ok(f, setup), /Local cutover verified/u);
  assert.match(ok(f, confirm), /Local cutover active/u);
  assert.match(JSON.stringify(readJSON(settings).hooks.Stop), /capture-cli\.mjs/u);
});

test('a tool that is turned off does not stop the upgrade', slow, async t => {
  const f = fixture(t, { claude: true }), settings = join(f.home, '.claude/settings.json');
  startServer(f, 'first', '0.162.0');
  mkdirSync(dirname(settings), { mode: 0o700 });
  writeFileSync(settings, '{ "hooks":\n', { mode: 0o600 });
  assert.equal(run(f, setup).status, 2);
  ok(f, ['config', '--local-capture', 'off', '--client', 'claude']);
  assert.match(ok(f, setup), /Local cutover verified/u);
});

test('turning saving off and uninstalling wait for a conversation that is being saved', slow, async t => {
  const f = fixture(t, { claude: true });
  startServer(f, 'first', '0.162.0');
  await currentEngine(f);
  const { migration } = await descriptor(f), settingsLock = join(f.env.CODEX_HOME, 'hooks.json.cairn-local.lock');
  // An engine change that is not finished stops the hooks of both tools.
  const change = join(f.root, '.cutover-' + migration.cutover.id, 'repair.json');
  writeFileSync(change, JSON.stringify({ version: 1, from: migration.targetEngineId, to: migration.targetEngineId }), { mode: 0o600 });
  const busy = await whileSaving(f, 'codex', undefined, () => run(f, setup));
  assert.equal(busy.status, 2, busy.output);
  assert.match(busy.output, /^Waited 45 seconds, but Codex was still busy, so its saving setting was not\s+changed\. Run the same command again in a moment\.$/mu);
  // Neither a wrong state nor a command without the user's options may be given.
  assert.doesNotMatch(busy.output, /local capture: |OFF|configuration_conflict|^npx @cairn-ink\/memory setup --local$/mu);
  assert.match(busy.output, unsaved('Claude Code and Codex'));
  // Ctrl-C ends the wait at once, and the same command can run again.
  const cancelled = await whileSaving(f, 'codex', undefined, () => interrupted(f, setup));
  assert.equal(cancelled.status, 130, cancelled.output);
  assert.ok(cancelled.seconds < 20, `setup went on for ${cancelled.seconds} seconds`);
  assert.match(cancelled.output, /^Cancelled\.$/mu);
  assert.match(cancelled.output, unsaved('Claude Code and Codex'));
  assert.match(cancelled.output, /^Setup is incomplete\. Run the same command again to continue\.$/mu);
  assert.doesNotMatch(cancelled.output, /^npx @cairn-ink\/memory setup/mu);
  assert.equal(existsSync(join(f.root, '.setup.lock')), false);
  // The same holds when a tool's settings were changed: no tool saves, so no tool is said to be on.
  // Claude Code has its hooks here, but no record of the choice.
  const hooks = join(f.env.CODEX_HOME, 'hooks.json'), { hooks: { Stop, ...events }, ...rest } = readJSON(hooks);
  const choices = join(f.root, 'capture-settings.json'), recorded = readFileSync(choices);
  writeFileSync(hooks, JSON.stringify({ ...rest, hooks: events }));
  writeFileSync(choices, JSON.stringify({ version: 1, clients: { codex: readJSON(choices).clients.codex } }));
  for (const args of [setup, [...setup, '--client', 'codex']]) {
    const { status, output } = run(f, args);
    assert.equal(status, 2, output);
    assert.match(output, /Codex local capture: blocked \(configuration_changed\)/u);
    assert.match(output, unsaved('Claude Code and Codex'));
    assert.doesNotMatch(output, /local capture: on/u);
  }
  writeFileSync(hooks, JSON.stringify({ ...rest, hooks: { ...events, Stop } }));
  writeFileSync(choices, recorded);
  assert.match(ok(f, setup), /Claude Code local capture: on[^]*Codex local capture: on/u);
  assert.equal(existsSync(change), false);
  ok(f, ['uninstall', '--local', '--client', 'claude', '--yes']);
  // Ctrl-C before the wait does not leave a change half done when nobody saves.
  writeFileSync(change, JSON.stringify({ version: 1, from: migration.targetEngineId, to: migration.targetEngineId }), { mode: 0o600 });
  const early = await interrupted(f, [...setup, '--client', 'codex'], 'connected to local memory');
  assert.equal(early.status, 0, early.output);
  assert.match(early.output, /Codex local capture: on/u);
  assert.equal(existsSync(change), false);
  writeFileSync(settingsLock, '', { mode: 0o600 });
  const locked = run(f, setup);
  unlinkSync(settingsLock);
  assert.equal(locked.status, 2, locked.output);
  assert.match(locked.output, /^Another Cairn setup is running\.$/mu);
  assert.ok(locked.output.includes(settingsLock), locked.output);
  assert.match(locked.output, /Claude Code local capture: on/u);
  assert.doesNotMatch(locked.output, /Codex local capture: |OFF|configuration_conflict/u);
  assert.ok((await descriptor(f)).clients.claude);
  // Turning off is recorded first, so a tool that is still busy only delays the rest.
  const off = [...setup, '--client', 'codex', '--no-capture'];
  for (const command of [() => run(f, off), () => interrupted(f, off)]) {
    const { status, output, seconds = 0 } = await whileSaving(f, 'codex', undefined, command);
    assert.equal(status, 2, output);
    assert.ok(seconds < 20, `setup went on for ${seconds} seconds`);
    assert.match(output, /^Conversation saving for Codex could not be turned off yet\. Your choice is\s+saved\./mu);
  }
  for (const args of [off, ['uninstall', '--local', '--yes']])
    assert.match(await whileSaving(f, 'codex', 25, () => ok(f, args)), /Waiting for Codex to finish saving the current message\.\.\.[^]*Codex local capture: off/u);
});

test('Ctrl-C while one tool is busy still turns the other one off', slow, async t => {
  const f = fixture(t, { claude: true }), off = ['config', '--local-capture', 'off'];
  startServer(f, 'first', '0.162.0');
  assert.equal(run(f, setup, previousEngine).status, 0);
  const phases = () => ['claude', 'codex'].map(client => readJSON(join(f.root, 'capture', client, 'installation.json')).phase);
  assert.deepEqual(phases(), ['active', 'active']);
  const { status, output, seconds } = await whileSaving(f, 'claude', undefined, () => interrupted(f, off));
  assert.equal(status, 2, output);
  assert.ok(seconds < 20, `the command went on for ${seconds} seconds`);
  assert.match(output, /^Conversation saving for Claude Code could not be turned off yet\. Your choice is\s+saved\./mu);
  assert.deepEqual(phases(), ['active', 'disabled']);
  ok(f, off);
  assert.deepEqual(phases(), ['disabled', 'disabled']);
});

test('a tool that waits for its own command does not stop the upgrade', slow, async t => {
  const f = fixture(t, { claude: true });
  assert.equal(run(f, [...setup, '--client', 'claude'], previousEngine).status, 0);
  ok(f, ['config', '--local-capture', 'off', '--client', 'claude']);
  startServer(f, 'first', '0.162.0');
  // Saving was turned off before, so the new tool waits until the user turns it on.
  const added = run(f, [...setup, '--client', 'codex'], previousEngine), turnOn = ['config', '--local-capture', 'on', '--client', 'codex'];
  assert.equal(added.status, 0, added.output);
  assert.ok(added.output.includes('npx @cairn-ink/memory ' + turnOn.join(' ')), added.output);
  const { clients: { codex } } = readJSON(join(f.root, 'capture-settings.json'));
  assert.deepEqual([codex.enabled, codex.retry], [true, true]);
  assert.match(ok(f, setup), /Local cutover verified/u);
  const confirmed = ok(f, confirm);
  assert.match(confirmed, /Local cutover active/u);
  assert.doesNotMatch(confirmed, /Codex local capture: on/u);
});

test('after a failed setup without saving, the command to repeat is the same one', slow, t => {
  const f = fixture(t, { claude: true });
  writeFileSync(join(f.parent, 'stage-previous-engine.mjs'), 'process.exit(1);\n');
  const { status, output } = run(f, [...setup, '--no-capture']);
  assert.notEqual(status, 0, output);
  assert.match(output, /^Setup is incomplete\. Run the same command again to continue\.$/mu);
  assert.doesNotMatch(output, /^npx @cairn-ink\/memory setup --local$/mu);
});

test('an upgrade that waits for a confirmation names every tool that is not saved', slow, async t => {
  const f = fixture(t, { claude: true });
  startServer(f, 'first', '0.162.0');
  assert.equal(run(f, setup, previousEngine).status, 0);
  for (const args of [setup, setup, ['status']]) assert.match(ok(f, args), unsaved('Claude Code and Codex'));
  const output = ok(f, ['local-cutover', '--abort']);
  assert.match(output, /Legacy service restored/u);
  assert.doesNotMatch(output, /not saved/u);
});
