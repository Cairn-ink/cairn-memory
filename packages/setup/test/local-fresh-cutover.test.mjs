import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { LOCAL_CAPTURE_FLAG } from '../lib/constants.mjs';
import { installedCutoverState } from '../lib/local-cutover-command.mjs';
import { readProviderConsentVersion } from '../lib/local-cutover-release.mjs';
import { readDescriptor, vectorArguments, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { launcherPath, launcherSource } from '../lib/local-launcher.mjs';
import { message } from '../lib/messages.mjs';
import { shellArgument, wrapLine } from '../lib/output.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';
import { claude, codex, confirm, installer as sourceInstaller, launch, linux, operator as runInstaller, prepare, providerFixture, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

const installer = process.env.CAIRN_SETUP_TEST_PACKAGE
  ? join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'bin/memory.mjs') : sourceInstaller;
const operator = (f, args, options) => runInstaller(f, args, { entry: installer, ...options });
const enableCapture = [...setup, LOCAL_CAPTURE_FLAG];
const detach = ['uninstall', '--local', '--yes'];
const current = f => readDescriptor(f.root, { allowV2: true });
const screen = (key, lang = 'en', params) => message(lang, key, params).split('\n').flatMap(wrapLine).join('\n');
const active = async f => {
  const descriptor = await current(f);
  assert.equal(descriptor.version, 'cairn-local-installation-v2');
  assert.equal(descriptor.engine.id, descriptor.migration.targetEngineId);
  assert.equal((await installedCutoverState(f.root, descriptor)).state, 'active');
  assert.equal(readFileSync(launcherPath(f.root), 'utf8'), launcherSource);
  return descriptor;
};

function fixture(t, { both = false, manual = false, blocked = false } = {}) {
  const cache = process.env.CAIRN_SETUP_NPM_CACHE;
  if (!engineCacheComplete(cache)) return skipMissingEngineCache(t, 'Fresh cutover requires the offline engine cache.');
  const { path: parent } = createTestWorkspace(t, { prefix: 'fresh-local-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin'), root = join(home, '.cairn-memory');
  for (const path of [home, bin]) mkdirSync(path, { mode: 0o700 });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), TMPDIR: parent, PATH: bin, LANG: 'C.UTF-8',
    CAIRN_SETUP_NPM_CACHE: cache, CAIRN_SETUP_NPM_OFFLINE: '1' };
  for (const name of both ? ['claude', 'codex'] : ['claude']) {
    const state = join(parent, name + '.json');
    const formatEvidence = fileURLToPath(new URL('../../../integrations/codex/test/fixtures/', import.meta.url));
    writeFileSync(state, JSON.stringify(name === 'claude' ? { noMcp: manual } : { version: '0.162.0', formatEvidence }));
    let source = '#!' + process.execPath + '\n' + fixtureBinaryGuard(parent) +
      'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
      readFileSync(new URL('./fake-' + name + '.mjs', import.meta.url), 'utf8');
    if (name === 'codex') {
      const evidence = readJSON(join(formatEvidence, 'binary-0.162.0/format.json'));
      source += '\n/*\n' + Object.values(evidence.hooks).map(value => JSON.stringify(value, null, 2)).join('\n') +
        '\n' + SERDE_MARKERS.join('\n') + '\n*/\n';
    }
    writeFileSync(join(bin, name), source, { mode: 0o700 });
  }
  if (blocked) {
    mkdirSync(join(home, '.claude'), { mode: 0o700 });
    writeFileSync(join(home, '.claude/settings.json'), '{', { mode: 0o600 });
  }
  assertFixtureClients(env, parent);
  return { home, root, parent, env, inspection: { fallbackParent: parent, managedPaths: [] } };
}

for (const lang of ['en', 'zh']) test('fresh local setup reaches active in one run (' + lang + ')', linux, async t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  const result = launch(f, installer, [...setup, '--lang', lang]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const snapshot = readFileSync(new URL('./snapshots/local-fresh-' + lang + '.txt', import.meta.url), 'utf8');
  const { version } = readJSON(new URL('../package.json', import.meta.url));
  assert.equal(result.stdout.replace(version, '<version>'), snapshot);
  assert.ok(result.stdout.endsWith(screen('local_fresh_active', lang) + '\n'));
  assert.equal(result.stdout.split(screen('local_fresh_privacy', lang)).length, 2);
  assert.ok(!result.stdout.includes(screen('local_provider_consent_v2', lang)));
  const descriptor = await active(f);
  for (const [name, client] of [['claude', claude(f)], ['codex', await codex(f)]]) {
    assert.deepEqual([...client.args], vectorArguments(f.root, descriptor.clients[name].vector));
    assert.notEqual(client.args[0], launcherPath(f.root));
  }
  assert.equal(await readProviderConsentVersion(f.root, descriptor), 0);
  const reply = launch(f, launcherPath(f.root), [], { input: tool('remember_memory', { content: 'Synthetic cobalt bridge.' }) });
  try {
    assert.equal(reply.status, 0, reply.stderr);
    assert.equal(JSON.parse(JSON.parse(reply.stdout).result.content[0].text).ok, true);
  } finally { operator(f, ['daemon', 'stop', '--local']); }
});

for (const agree of [false, true]) test('one keyed disclosure, explicit agreement ' + agree, linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const output = operator(f, agree ? [...setup, '--agree-card-embeddings'] : setup, { env: { OPENAI_API_KEY: providerFixture } });
  assert.equal(output.split(screen('local_provider_consent_v2')).length, 2);
  assert.equal(output.split(screen('local_fresh_privacy')).length, 2);
  assert.ok(!output.includes(screen('local_privacy')));
  assert.ok(output.endsWith(screen('local_fresh_active') + '\n'));
  assert.equal(await readProviderConsentVersion(f.root, await active(f)), agree ? 2 : 1);
});

test('a failed lease automatically restores live v1 capture and registration, then a later upgrade works', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  // Fail at the first lease, after the cutover journal has been published.
  const preload = join(f.parent, 'busy.mjs'), marker = join(f.parent, 'lease-attempt');
  writeFileSync(preload, `import cp from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawn;
    cp.spawn = (name, args, options) => {
      if (name !== '/usr/bin/python3') return spawn(name, args, options);
      writeFileSync(${JSON.stringify(marker)}, 'busy');
      return spawn(process.execPath, ['-e', 'console.log("busy")'], options);
    };
    syncBuiltinESMExports();`);
  const output = operator(f, setup, { preload });
  assert.ok(existsSync(marker));
  assert.ok(output.endsWith([screen('local_fresh_kept_legacy'), screen('local_next_finish_upgrade'),
    'npx @cairn-ink/memory setup --local', ''].join('\n')), output);
  const legacy = await readDescriptor(f.root);
  assert.equal(legacy.state, 'installed');
  assert.equal(legacy.migration, undefined);
  assert.ok(!readdirSync(f.root).some(name => name.startsWith('.cutover-')));
  assert.ok(!existsSync(launcherPath(f.root)));
  assert.equal(readJSON(join(f.root, 'capture/claude/installation.json')).phase, 'active');
  const { args: [entry, ...args] } = claude(f);
  assert.deepEqual([entry, ...args], vectorArguments(f.root, legacy.clients.claude.vector));
  const reply = launch(f, entry, args, { input: tool('remember_memory', { content: 'Synthetic amber pier.' }),
    env: { NODE_OPTIONS: '--max-old-space-size=4096' } });
  assert.equal(reply.status, 0, reply.stderr);
  assert.equal(JSON.parse(JSON.parse(reply.stdout).result.content[0].text).ok, true);
  assert.match(operator(f, setup), /Local cutover verified/u);
  assert.ok(!existsSync(launcherPath(f.root)));
  operator(f, confirm);
  await active(f);
});

for (const mode of ['manual', 'blocked', 'client', 'noCapture']) test('fresh v1 route for ' + mode, linux, async t => {
  const f = fixture(t, { [mode]: true });
  if (!f) return;
  const flags = mode === 'client' ? ['--client', 'claude'] : mode === 'noCapture' ? ['--no-capture'] : [];
  const output = operator(f, [...setup, ...flags], { code: mode === 'manual' ? 1 : mode === 'blocked' ? 2 : 0 });
  const descriptor = await readDescriptor(f.root);
  assert.equal(descriptor.version, 'cairn-local-installation-v1');
  assert.ok(!existsSync(launcherPath(f.root)));
  assert.ok(!output.includes(screen('local_fresh_active')));
  if (!flags.length) {
    const notice = output.indexOf(screen('local_fresh_kept_legacy'));
    assert.ok(notice > output.indexOf(screen('local_fresh_privacy')) && notice >= 0, output);
    assert.ok(output.indexOf('Next: reopen') > notice, output);
  }
  if (flags.length) {
    assert.ok(output.includes(screen('local_legacy_privacy')));
    assert.equal(output.includes(screen('local_next_finish_upgrade')), mode === 'client');
    assert.equal(existsSync(descriptor.database.path), mode === 'client');
  }
  if (mode === 'noCapture') {
    assert.ok(!existsSync(join(f.root, 'capture/claude/installation.json')));
    writeFileSync(launcherPath(f.root), launcherSource, { mode: 0o600 });
    operator(f, [...detach, '--purge-config']);
    assert.equal(readFileSync(launcherPath(f.root), 'utf8'), launcherSource);
  }
});

test('setup backfills an older active descriptor, repairs stale bytes and restores the launcher on reattach', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--client', 'claude']);
  const legacy = await readDescriptor(f.root);
  operator(f, setup);
  operator(f, confirm);
  const descriptor = await active(f), path = launcherPath(f.root);
  unlinkSync(path);
  descriptor.engine = legacy.engine;
  descriptor.clients = legacy.clients;
  await withLocalLock(f.root, () => writeDescriptor(f.root, descriptor));
  operator(f, [...setup, '--dry-run']);
  assert.ok(!existsSync(path));
  operator(f, setup);
  await active(f);
  writeFileSync(path, '// stale');
  operator(f, setup);
  await active(f);
  operator(f, detach);
  assert.ok(!existsSync(path));
  operator(f, setup);
  await active(f);
});

test('first opt-in refuses legacy config and publishes only current hooks in one setup', linux, async t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  const off = operator(f, [...setup, '--no-capture']);
  assert.ok(off.includes('setup --local ' + LOCAL_CAPTURE_FLAG), off);
  const before = await readDescriptor(f.root);
  for (const flags of [[], ['--client', 'codex']]) {
    const result = operator(f, ['config', '--local-capture', 'on', ...flags], { code: 2 });
    assert.ok(result.includes(screen('local_capture_use_setup')), result);
    assert.ok(!existsSync(before.database.path));
  }
  const output = operator(f, enableCapture);
  assert.ok(output.endsWith(screen('local_fresh_active') + '\n'), output);
  const descriptor = await active(f);
  assert.equal(descriptor.ownerId, before.ownerId);
  for (const [client, path] of [['claude', '.claude/settings.json'], ['codex', '.codex/hooks.json']]) {
    const journal = readJSON(join(f.root, '.cutover-' + descriptor.migration.cutover.id, 'capture-' + client + '.json'));
    assert.equal(journal.original, '');
    assert.equal(journal.stage, 'capture-armed');
    assert.equal(readFileSync(join(f.home, path), 'utf8'), journal.published);
    assert.match(journal.published, /capture-cli\.mjs/u);
    assert.doesNotMatch(journal.published, /local-setup-cli/u);
  }
});

test('an external --db stays on v1 with the normal two-step instructions', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const db = join(f.parent, 'store.sqlite');
  const output = operator(f, [...setup, '--db', db]);
  assert.ok(output.includes(screen('local_legacy_privacy')));
  assert.ok(output.includes(screen('local_next_finish_upgrade')));
  assert.equal((await readDescriptor(f.root)).database.path, db);
  assert.match(operator(f, setup), /Local cutover verified/u);
  operator(f, confirm);
  await active(f);
});

test('an opt-out with a missing external parent creates neither directory nor database', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const db = join(f.parent, 'uncreated', 'store.sqlite');
  const output = operator(f, [...setup, '--no-capture', '--db', db]);
  assert.ok(!output.includes(screen('local_next_finish_upgrade')));
  assert.ok(!existsSync(dirname(db)));
  assert.equal((await readDescriptor(f.root)).state, 'installed');
});

test('foreign search shards, cache companions and private stages rule out automatic retirement', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const data = join(f.root, 'data'), db = join(data, 'memory.sqlite');
  mkdirSync(db + '.raw-search', { mode: 0o700, recursive: true });
  const files = [db + '.raw-search/user', db + '.context-read-product-v1.1.sqlite-shm',
    join(data, '.memory.sqlite.context-read-v1.sqlite.cairn-create-1-11111111-1111-1111-1111-111111111111')];
  for (const path of files) writeFileSync(path, 'foreign', { mode: 0o600 });
  const output = operator(f, setup);
  assert.ok(output.includes(screen('local_next_finish_upgrade')), output);
  assert.equal((await readDescriptor(f.root)).database.path, db);
  for (const path of files) assert.equal(readFileSync(path, 'utf8'), 'foreign');
});

// Run a real interactive installer. The agreement question is outside the
// setup lock, so another operator can make changes here without a test API.
function duringConsent(f, mutation, code = 0) {
  const entry = join(f.parent, 'interactive.mjs');
  writeFileSync(entry, `
    import { main } from ${JSON.stringify(join(dirname(installer), '../lib/setup.mjs'))};
    import { spawnSync } from 'node:child_process';
    import { copyFileSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
    const root = ${JSON.stringify(f.root)}, home = ${JSON.stringify(f.home)};
    const db = root + '/data/memory.sqlite';
    const cli = ${JSON.stringify(installer)};
    const marker = ${JSON.stringify(join(f.parent, 'prompted'))};
    process.exitCode = await main(process.argv.slice(2), { interactive: true, prompt: async question => {
      if (question.includes('Agree?')) {
        ${mutation}
        writeFileSync(marker, 'yes', { flag: 'wx' });
      }
      return 'yes';
    } });
  `);
  const output = operator(f, setup, { entry, code, env: { OPENAI_API_KEY: providerFixture } });
  assert.ok(existsSync(join(f.parent, 'prompted')));
  return output;
}

for (const [name, mutation] of [
  ['an identical copy on another inode', "copyFileSync(db, db + '.copy'); renameSync(db + '.copy', db);"],
  ['a late foreign sidecar', "writeFileSync(db + '.context-read-v1.sqlite', 'foreign', { mode: 0o600 });"],
  ['a legacy memory', `const client = JSON.parse(readFileSync(home + '/.claude.json')).mcpServers['cairn-local'];
    const child = spawnSync(client.command, client.args, { env: { HOME: home, NODE_OPTIONS: '--max-old-space-size=4096' },
      encoding: 'utf8', input: ${JSON.stringify(tool('remember_memory', { content: 'Synthetic copper island.' }))} });
    if (child.status !== 0 || !JSON.parse(JSON.parse(child.stdout).result.content[0].text).ok) throw Error('write failed');`],
  ['capture off', `const child = spawnSync(process.execPath, [cli, 'config', '--local-capture', 'off']);
    if (child.status !== 0) throw Error('disable failed');`],
]) test('consent gap preserves v1 after ' + name, linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const output = duringConsent(f, mutation);
  assert.ok(output.includes(screen('local_fresh_kept_legacy')), output);
  assert.ok(output.includes(screen('local_next_finish_upgrade')));
  const legacy = await readDescriptor(f.root);
  assert.equal(legacy.state, 'installed');
  if (name === 'capture off') assert.equal(readJSON(join(f.root, 'capture/claude/installation.json')).phase, 'disabled');
  if (name === 'a late foreign sidecar') assert.equal(readFileSync(legacy.database.path + '.context-read-v1.sqlite', 'utf8'), 'foreign');
});

test('a missing registration at consent cannot produce a working-v1 claim', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const output = duringConsent(f, "unlinkSync(home + '/.claude.json');", 2);
  assert.ok(!output.includes(screen('local_fresh_kept_legacy')));
  assert.ok(output.includes(screen('local_cutover_client_changed')), output);
  assert.equal((await readDescriptor(f.root)).state, 'installed');
  const command = output.trimEnd().split('\n').at(-1);
  assert.equal(command, 'npx @cairn-ink/memory setup --local --client claude');
  operator(f, command.split(' ').slice(2));
  assert.deepEqual(claude(f).args, vectorArguments(f.root, (await readDescriptor(f.root)).clients.claude.vector));
  assert.match(operator(f, setup), /Local cutover verified/u);
});

test('failed candidate add restores the original registration without obsolete commands', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const script = join(f.env.PATH, 'claude');
  const source = readFileSync(script, 'utf8');
  const first = source.indexOf('\n') + 1;
  writeFileSync(script, source.slice(0, first) +
    "if (process.argv.includes('add') && process.argv.some(arg => arg.includes('/core-local-v1-'))) process.exit(7);\n" +
    source.slice(first));
  const output = operator(f, setup);
  assert.ok(output.includes(screen('local_fresh_kept_legacy')), output);
  assert.doesNotMatch(output, /claude mcp (remove|add)/u);
  const descriptor = await readDescriptor(f.root);
  assert.deepEqual(claude(f).args, vectorArguments(f.root, descriptor.clients.claude.vector));
});

// Mutate only after prepare releases the setup lock, before confirm reacquires it.
function betweenSteps(f, change, code) {
  const preload = join(f.parent, 'after-prepare.mjs');
  const marker = join(f.parent, 'gap');
  writeFileSync(preload, `
    import promises from 'node:fs/promises';
    import { readFileSync, writeFileSync, existsSync, copyFileSync, renameSync } from 'node:fs';
    import { createHash, randomUUID } from 'node:crypto';
    import { syncBuiltinESMExports } from 'node:module';
    const root = ${JSON.stringify(f.root)}, marker = ${JSON.stringify(marker)};
    const rm = promises.rm;
    promises.rm = async (path, ...args) => {
      await rm(path, ...args);
      if (path !== root + '/.setup.lock' || existsSync(marker)) return;
      const file = root + '/installation.json';
      const d = JSON.parse(readFileSync(file));
      if (d.migration?.state !== 'verified') return;
      const c = d.migration.cutover;
      ${change}
      writeFileSync(marker, c.attemptId);
    };
    syncBuiltinESMExports();
  `);
  const output = operator(f, setup, { preload, code });
  assert.ok(existsSync(marker));
  return output;
}

test('a rotated attempt under the original cutover ID is neither confirmed nor aborted', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const output = betweenSteps(f, `
    const id = randomUUID();
    c.targetPath = c.targetPath.replace(c.attemptId, id);
    c.attemptId = id;
    writeFileSync(file, JSON.stringify(d));
  `, 2);
  const { migration } = await current(f);
  assert.equal(migration.cutover.attemptId, readFileSync(join(f.parent, 'gap'), 'utf8'));
  assert.notEqual(migration.cutover.id, migration.cutover.attemptId);
  assert.equal(migration.state, 'verified');
  assert.equal(migration.cutover.aborting, false);
  assert.ok(!output.includes(screen('local_fresh_kept_legacy')));
  assert.ok(!output.includes(screen('local_fresh_active')));
});

for (const [name, change] of [
  ['capture preference', `const settings = root + '/capture-settings.json';
    const value = JSON.parse(readFileSync(settings));
    value.clients.claude.enabled = false;
    writeFileSync(settings, JSON.stringify(value));`],
  ['source inode', `copyFileSync(c.sourcePath, c.sourcePath + '.copy');
    renameSync(c.sourcePath + '.copy', c.sourcePath);`],
  ['cache stage', `writeFileSync(root + '/data/.memory.sqlite.context-read-v1.sqlite.cairn-create-2-' + randomUUID(), 'foreign', { mode: 0o600 });`],
]) test('confirm rechecks ' + name + ' after verification', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const output = betweenSteps(f, change, 0);
  assert.ok(output.includes(screen('local_fresh_kept_legacy')), output);
  assert.equal((await readDescriptor(f.root)).state, 'installed');
  assert.ok(!existsSync(launcherPath(f.root)));
});

test('manual confirmation refuses a foreign launcher before retirement and backup removal', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--client', 'claude']);
  const old = claude(f);
  operator(f, setup);
  const { migration: { cutover } } = await current(f);
  const maintenance = join(f.root, '.cutover-' + cutover.id);
  const path = launcherPath(f.root);
  writeFileSync(path, '// mine', { mode: 0o600 });
  operator(f, confirm, { code: 2 });
  assert.equal(readFileSync(path, 'utf8'), '// mine');
  assert.equal(existsSync(join(maintenance, 'activation.json')), false);
  assert.ok(existsSync(join(maintenance, 'backup-' + cutover.attemptId, 'proof.json')));
  assert.ok(lstatSync(cutover.sourcePath).size > 4096);
  assert.deepEqual(claude(f), old);
  unlinkSync(path);
  operator(f, confirm);
  await active(f);
  chmodSync(path, 0o700);
  operator(f, detach);
  assert.equal(existsSync(path), false);
});

test('current default setup and scoped repair preserve hooks and unchecked legacy receipts', linux, async t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, setup);
  const d = await active(f);
  const hooks = join(f.home, '.claude/settings.json');
  const native = readFileSync(hooks, 'utf8');
  assert.match(native, /capture-cli\.mjs/u);
  assert.doesNotMatch(native, /local-setup-cli/u);
  const original = structuredClone(d.clients.codex.vector);
  const manifest = readJSON(new URL('../runtime/engine/manifest.json', import.meta.url));
  d.engine = { id: d.migration.sourceEngineId, package: manifest.package.name, packageVersion: manifest.package.version,
    sha256: '0'.repeat(64) };
  for (const client of Object.values(d.clients)) {
    Object.assign(client.vector, { engineId: d.engine.id, databasePath: d.database.path });
  }
  await withLocalLock(f.root, () => writeDescriptor(f.root, d));
  operator(f, [...setup, '--client', 'claude']);
  const repaired = await active(f);
  assert.deepEqual(repaired.clients.codex, d.clients.codex);
  assert.equal(repaired.clients.claude.vector.engineId, repaired.engine.id);
  assert.equal(readFileSync(hooks, 'utf8'), native);
  operator(f, [...setup, '--client', 'codex']);
  assert.deepEqual({ ...(await active(f)).clients.codex.vector }, original);
});

test('oversize active publication is rejected before starting activation', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--client', 'claude']);
  operator(f, setup);
  const d = await current(f), c = d.migration.cutover;
  const namespaces = c.result.captureControls.namespaces;
  const size = () => Buffer.byteLength(JSON.stringify(d, null, 2) + '\n');
  while (size() < 65530) {
    namespaces.push({ ownerId: 'user-' + namespaces.length, scope: 'personal', projectId: null,
      generation: 'v', paused: false, enabled: true });
  }
  namespaces.pop();
  for (const ns of namespaces.slice(-2)) ns.generation += 'x'.repeat(Math.min(190, 65530 - size()));
  assert.equal(size(), 65530);
  await withLocalLock(f.root, () => writeDescriptor(f.root, d));
  operator(f, confirm, { code: 2 });
  assert.equal((await installedCutoverState(f.root, await current(f))).state, 'verified');
  assert.ok(lstatSync(c.sourcePath).size > 4096);
  assert.ok(!existsSync(launcherPath(f.root)));
});

for (const event of ['first-open', 'not-routable']) test('fresh disclosure has a v1 ending on ' + event, linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const preload = join(f.parent, 'race.mjs');
  const marker = join(f.parent, 'observed');
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { writeFileSync, copyFileSync, constants } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const db = ${JSON.stringify(join(f.root, 'data/memory.sqlite'))};
    const marker = ${JSON.stringify(marker)};
    const { link, access } = fs;
    fs.link = async (from, to) => {
      if (to === db && ${event === 'first-open'}) {
        copyFileSync(from, to, constants.COPYFILE_EXCL);
        writeFileSync(marker, 'opened');
      }
      return link(from, to);
    };
    fs.access = async (path, mode) => {
      if (path === process.execPath && mode === constants.X_OK && ${event === 'not-routable'}) {
        writeFileSync(marker, 'unroutable');
        throw Object.assign(new Error(), { code: 'EACCES' });
      }
      return access(path, mode);
    };
    syncBuiltinESMExports();
  `);
  const output = operator(f, setup, { preload });
  assert.ok(existsSync(marker));
  assert.ok(output.includes(screen('local_fresh_privacy')));
  assert.ok(output.includes(screen('local_fresh_kept_legacy')), output);
  assert.equal(output.includes(screen('local_next_finish_upgrade')), event === 'first-open');
  assert.equal((await readDescriptor(f.root)).state, 'installed');
});

async function assertCaptureOff(f) {
  const descriptor = await readDescriptor(f.root);
  assert.equal(descriptor.state, 'installed');
  const receipt = readJSON(join(f.root, 'capture-settings.json')).clients.claude;
  assert.equal(receipt.currentOnly, true);
  assert.equal(receipt.enabled, false);
  assert.ok(!existsSync(descriptor.database.path));
  assert.ok(!existsSync(join(f.home, '.claude/settings.json')));
  assert.ok(!existsSync(join(f.root, 'capture')));
  assert.ok(!existsSync(join(f.root, 'capture-claude-request.json')));
}

test('fresh opt-out ignores piped input and only interactive y enables saving', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--no-capture']);
  const question = 'Turn conversation saving back on? (y/N)';
  const piped = operator(f, setup, { input: 'y\n' });
  assert.ok(!piped.includes(question));
  await assertCaptureOff(f);
  const entry = join(f.parent, 'resume.mjs');
  writeFileSync(entry, `
    import { main } from ${JSON.stringify(join(dirname(installer), '../lib/setup.mjs'))};
    process.exitCode = await main(process.argv.slice(2), { interactive: true, prompt: async question => {
      console.log(question.trimEnd());
      return process.env.ANSWER;
    } });`);
  for (const answer of ['', 'n', 'yes', 'y']) {
    const output = operator(f, setup, { entry, env: { ANSWER: answer } });
    assert.equal(output.split('\n').filter(line => line === question).length, 1, output);
    if (answer !== 'y') await assertCaptureOff(f);
  }
  await active(f);
  const hooks = readFileSync(join(f.home, '.claude/settings.json'), 'utf8');
  assert.match(hooks, /capture-cli\.mjs/u);
  assert.doesNotMatch(hooks, /local-setup-cli/u);
});

test('conflicting capture options are refused before setup', linux, t => {
  const f = fixture(t);
  if (!f) return;
  for (const flags of [[LOCAL_CAPTURE_FLAG, '--no-capture'], ['--no-capture', LOCAL_CAPTURE_FLAG]]) {
    const result = launch(f, installer, [...setup, ...flags, '--lang', 'en']);
    assert.equal(result.status, 2);
    assert.ok((result.stdout + result.stderr).includes(screen('local_capture_conflict')));
    assert.ok(!existsSync(f.root));
  }
});

for (const scenario of ['npm retry', 'ordinary npm failure', 'uninstall after npm failure', 'shared parent']) test('fresh opt-out remains current-only after ' + scenario, linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const args = [...setup, '--no-capture'];
  if (scenario !== 'shared parent') {
    const cache = join(f.parent, 'empty-cache');
    mkdirSync(cache, { mode: 0o700 });
    const output = operator(f, scenario === 'npm retry' ? args : setup, { code: 1, env: { CAIRN_SETUP_NPM_CACHE: cache } });
    assert.ok(output.includes(screen('local_engine_install_failed')), output);
    assert.equal((await readDescriptor(f.root)).operation.currentOnly, scenario === 'npm retry' ? true : undefined);
    if (scenario === 'uninstall after npm failure') {
      operator(f, detach);
      assert.equal((await readDescriptor(f.root)).state, 'uninstalled');
    }
  } else {
    const shared = join(f.parent, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o1777);
    f.env.CAIRN_MEMORY_HOME = f.root = join(shared, 'new-root');
  }
  operator(f, args);
  const refusal = operator(f, ['config', '--local-capture', 'on'], { code: 2 });
  assert.ok(refusal.includes(screen('local_capture_use_setup')));
  await assertCaptureOff(f);
  operator(f, setup);
  await assertCaptureOff(f);
  operator(f, enableCapture);
  await active(f);
  assert.match(readFileSync(join(f.home, '.claude/settings.json'), 'utf8'), /capture-cli\.mjs/u);
});

async function crashAtStaging(f) {
  const entry = join(f.parent, 'crash.mjs');
  writeFileSync(entry, `
    import { main } from ${JSON.stringify(join(dirname(installer), '../lib/setup.mjs'))};
    import { cutoverImport } from ${JSON.stringify(join(dirname(installer), '../lib/local-cutover-runtime.mjs'))};
    const { withWriteObserver } = await cutoverImport('state');
    await withWriteObserver(({ path }) => {
      if (path.endsWith('/activation.json')) process.kill(process.pid, 'SIGKILL');
    }, () => main(process.argv.slice(2)));`);
  const killed = launch(f, entry, setup);
  assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr);
  const { migration: { cutover } } = await current(f);
  const receipt = readJSON(join(f.root, '.cutover-' + cutover.id, 'activation.json'));
  assert.equal(receipt.phase, 'staging');
  assert.equal(receipt.automatic, true);
  const cache = cutover.sourcePath + '.raw-search', file = join(cache, 'saved');
  mkdirSync(cache, { mode: 0o700 });
  writeFileSync(file, 'synthetic search content', { mode: 0o600 });
  return { cutover, cache, file };
}

test('automatic staging survives SIGKILL without traversing a restored search directory', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const { cache, file } = await crashAtStaging(f);
  const preload = join(f.parent, 'walk.mjs'), walked = join(f.parent, 'walked');
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readdir;
    fs.readdir = (path, ...args) => {
      if (path === ${JSON.stringify(cache)}) writeFileSync(${JSON.stringify(walked)}, 'yes');
      return read(path, ...args);
    };
    syncBuiltinESMExports();`);
  operator(f, setup, { preload, code: 2 });
  assert.ok(!existsSync(walked));
  assert.equal(readFileSync(file, 'utf8'), 'synthetic search content');
  assert.ok(!existsSync(launcherPath(f.root)));
});

test('first opt-in records the actual settings mode under umask 077', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--no-capture']);
  const native = join(f.home, '.claude/settings.json');
  mkdirSync(dirname(native), { mode: 0o700, recursive: true });
  writeFileSync(native, '{}');
  chmodSync(native, 0o644);
  const preload = join(f.parent, 'private.mjs');
  writeFileSync(preload, 'process.umask(0o077);');
  operator(f, enableCapture, { preload });
  const d = await active(f);
  const journal = readJSON(join(f.root, '.cutover-' + d.migration.cutover.id, 'capture-claude.json'));
  assert.equal(journal.mode, 0o644);
  assert.equal(journal.publishedMode, 0o600);
  assert.equal(lstatSync(native).mode & 0o777, journal.publishedMode);
  assert.equal(journal.stage, 'capture-armed');
});

test('failed first opt-in retries preparation and arms current capture', linux, async t => {
  const f = fixture(t, { blocked: true });
  if (!f) return;
  operator(f, [...setup, '--no-capture']);
  const initial = choices(f);
  operator(f, enableCapture, { code: 2 });
  checkDecisions(f, initial, tools);
  const native = join(f.home, '.claude/settings.json');
  assert.equal(readFileSync(native, 'utf8'), '{');
  assert.ok(!existsSync((await readDescriptor(f.root)).database.path));
  writeFileSync(native, '{}');
  const command = plainRetry(f, [native]);
  const before = choices(f);
  operator(f, command);
  checkDecisions(f, before, tools);
  checkTool(f, 'claude', true, { binding: 'armed' });
  checkWaiting(f, 'codex');
  const d = await active(f);
  const journal = readJSON(join(f.root, '.cutover-' + d.migration.cutover.id, 'capture-claude.json'));
  assert.equal(journal.stage, 'capture-armed');
  assert.equal(readFileSync(native, 'utf8'), journal.published);
  assert.match(journal.published, /capture-cli\.mjs/u);
});

test('repair refuses a 65536-byte older descriptor before switching clients or fencing', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--client', 'claude']);
  const legacy = await readDescriptor(f.root);
  operator(f, setup);
  operator(f, confirm);
  const d = await active(f);
  const maintenance = join(f.root, '.cutover-' + d.migration.cutover.id);
  d.engine = legacy.engine;
  d.clients = legacy.clients;
  d.clients.claude.vector.node = d.node = '/old/node';
  const namespaces = d.migration.cutover.result.captureControls.namespaces;
  const size = () => Buffer.byteLength(JSON.stringify(d, null, 2) + '\n');
  while (size() <= 65536) namespaces.push({ ownerId: 'user-' + namespaces.length, scope: 'personal',
    projectId: null, generation: 'v', paused: false, enabled: true });
  namespaces.pop();
  for (const ns of namespaces.slice(-2)) ns.generation += 'x'.repeat(Math.min(190, 65536 - size()));
  assert.equal(size(), 65536);
  await withLocalLock(f.root, () => writeDescriptor(f.root, d));
  const before = claude(f), hooks = join(f.home, '.claude/settings.json'), native = readFileSync(hooks);
  const output = operator(f, setup, { code: 2 });
  assert.ok(output.includes(screen('local_repair_too_large')), output);
  assert.ok(!existsSync(join(maintenance, 'repair.json')));
  assert.deepEqual(claude(f), before);
  assert.deepEqual(readFileSync(hooks), native);
  assert.equal((await current(f)).node, '/old/node');
});

for (const fallback of [false, true]) test('interactive Local discloses before client choice and ' +
  (fallback ? 'explains fallback' : 'chains through consent'), linux, async t => {
  const f = fixture(t, { blocked: fallback });
  if (!f) return;
  const entry = join(f.parent, 'choose-local.mjs');
  writeFileSync(entry, `
    import { main } from ${JSON.stringify(join(dirname(installer), '../lib/setup.mjs'))};
    process.exitCode = await main(process.argv.slice(2), { interactive: true, prompt: async question => {
      console.log(question);
      return question.includes('(1/2)') ? '1' : 'yes';
    } });`);
  const output = operator(f, ['setup'], { entry, code: fallback ? 2 : 0, env: { OPENAI_API_KEY: providerFixture } });
  const privacy = output.indexOf(screen('local_fresh_privacy'));
  const question = output.indexOf('Connect Claude Code? (Y/n)');
  assert.ok(privacy >= 0 && question > privacy, output);
  if (fallback) {
    assert.ok(output.indexOf(screen('local_fresh_kept_legacy')) > question, output);
    assert.equal((await readDescriptor(f.root)).version, 'cairn-local-installation-v1');
  } else {
    assert.ok(output.endsWith(screen('local_fresh_active') + '\n'), output);
    assert.equal(await readProviderConsentVersion(f.root, await active(f)), 2);
  }
});

const privateText = 'Synthetic memory and conversation 79261';
function assertPrivate(result) {
  assert.ok(!result.stdout.includes(privateText));
  assert.ok(!result.stderr.includes(privateText));
}

test('deferred #6 interrupted launcher link refuses without printing private bytes', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const preload = join(f.parent, 'link.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      link(from, to);
      if (to === ${JSON.stringify(launcherPath(f.root))}) process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();`);
  const killed = launch(f, installer, setup, { preload });
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(lstatSync(launcherPath(f.root)).nlink, 2);
  writeFileSync(launcherPath(f.root), privateText);
  const lock = join(f.root, '.setup.lock');
  assert.equal(readJSON(lock).pid, killed.pid);
  unlinkSync(lock);
  const result = launch(f, installer, setup);
  assert.equal(result.status, 2);
  assertPrivate(result);
});

test('deferred #7 an unowned wrapper blocks opt-out without exposing its contents', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const d = await active(f);
  unlinkSync(join(f.root, '.cutover-' + d.migration.cutover.id, 'launcher.json'));
  writeFileSync(launcherPath(f.root), privateText);
  const before = choices(f);
  const result = launch(f, installer, [...setup, '--no-capture']);
  assert.equal(result.status, 2);
  assertPrivate(result);
  assert.equal(readFileSync(launcherPath(f.root), 'utf8'), privateText);
  checkDecisions(f, before, tools);
  checkTool(f, 'claude', false, { binding: 'staged' });
  checkTool(f, 'codex', false);
});

test('deferred #9 fallback after a memory write at consent does not echo memory text', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const output = duringConsent(f, `
    const client = JSON.parse(readFileSync(home + '/.claude.json')).mcpServers['cairn-local'];
    const child = spawnSync(client.command, client.args, { env: { HOME: home, NODE_OPTIONS: '--max-old-space-size=4096' },
      encoding: 'utf8', input: ${JSON.stringify(tool('remember_memory', { content: privateText }))} });
    if (child.status !== 0 || !JSON.parse(JSON.parse(child.stdout).result.content[0].text).ok) throw Error('write failed');`);
  assert.ok(output.includes(screen('local_fresh_kept_legacy')));
  assert.ok(!output.includes(privateText));
});

test('deferred #11 a same-user swap at rename does not echo the replacement', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const path = launcherPath(f.root), preload = join(f.parent, 'replace.mjs');
  writeFileSync(path, '// stale');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(path)}) {
        rename(to, to + '.previous');
        fs.writeFileSync(to, ${JSON.stringify(privateText)}, { mode: 0o600 });
      }
      rename(from, to);
    };
    syncBuiltinESMExports();`);
  const result = launch(f, installer, setup, { preload });
  assert.equal(result.status, 0);
  assert.equal(readFileSync(path + '.previous', 'utf8'), '// stale');
  assertPrivate(result);
});

test('an earlier installer’s disabled preference remains off on plain setup', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--no-capture'], { entry: fileURLToPath(new URL('./legacy-setup.mjs', import.meta.url)) });
  const settings = join(f.root, 'capture-settings.json');
  const before = readJSON(settings).clients.claude;
  assert.equal(before.currentOnly, undefined);
  assert.equal(before.enabled, false);
  operator(f, setup);
  assert.deepEqual(readJSON(settings).clients.claude, before);
  assert.ok(!existsSync((await readDescriptor(f.root)).database.path));
});

test('first opt-in retry with an opened store requires confirmation and hands off capture', linux, async t => {
  const f = fixture(t, { blocked: true });
  if (!f) return;
  operator(f, [...setup, '--no-capture']);
  const { args: [entry, ...args] } = claude(f);
  const write = launch(f, entry, args, { input: tool('remember_memory', { content: 'Synthetic violet pier.' }),
    env: { NODE_OPTIONS: '--max-old-space-size=4096' } });
  assert.equal(write.status, 0, write.stderr);
  assert.equal(JSON.parse(JSON.parse(write.stdout).result.content[0].text).ok, true);
  const initial = choices(f);
  operator(f, enableCapture, { code: 2 });
  checkDecisions(f, initial, tools);
  const native = join(f.home, '.claude/settings.json');
  writeFileSync(native, '{}');
  const command = plainRetry(f, [native]);
  const before = choices(f);
  const output = operator(f, command, { code: 2 });
  const prepared = checkDecisions(f, before, tools);
  assert.ok(output.includes(screen('local_capture_prepared')), output);
  assert.equal(readJSON(join(f.root, 'capture/claude/installation.json')).phase, 'prepared');
  assert.equal(readFileSync(native, 'utf8'), '{}');
  const instruction = output.replace(/\s+/gu, ' ').match(/npx @cairn-ink\/memory setup --local/u);
  assert.ok(instruction, output);
  const verified = operator(f, instruction[0].split(' ').slice(2));
  assert.match(verified, /Local cutover verified/u);
  assert.equal(readFileSync(native, 'utf8'), '{}');
  operator(f, confirmCommand(verified));
  await active(f);
  checkDecisions(f, prepared);
  checkTool(f, 'claude', true, { binding: 'armed' });
  checkWaiting(f, 'codex');
  assert.match(readFileSync(native, 'utf8'), /capture-cli\.mjs/u);
});

for (const change of ['abort and reprepare', 'missing receipt']) {
  test('plain setup refuses a stale automatic resume after ' + change, linux, async t => {
    const f = fixture(t);
    if (!f) return;
    const { cutover, cache, file } = await crashAtStaging(f);
    const before = readFileSync(file), directory = lstatSync(cache), saved = lstatSync(file);
    const preload = join(f.parent, 'before-lock.mjs'), observed = join(f.parent, 'before-lock.json');
    // Run the competing CLIs synchronously at the link, before this process owns the lock.
    writeFileSync(preload, `
      import assert from 'node:assert/strict';
      import { spawnSync } from 'node:child_process';
      import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const root = ${JSON.stringify(f.root)}, link = fs.link;
      let paused = false;
      fs.link = (from, to, ...args) => {
        if (!paused && to === root + '/.cutover.lock' && from.startsWith(to + '.owner-')) {
          paused = true;
          const run = args => {
            const result = spawnSync(process.execPath, [${JSON.stringify(installer)}, ...args, '--lang', 'en'],
              { encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
            assert.equal(result.status, 0, result.stdout + result.stderr);
            return result.stdout;
          };
          if (${change === 'abort and reprepare'}) {
            assert.match(run(['local-cutover', '--abort']), /Local cutover aborted/u);
            assert.match(run(['setup', '--local']), /Local cutover verified/u);
          } else unlinkSync(${JSON.stringify(join(f.root, '.cutover-' + cutover.id, 'activation.json'))});
          writeFileSync(${JSON.stringify(observed)}, readFileSync(root + '/installation.json'));
        }
        return link(from, to, ...args);
      };
      syncBuiltinESMExports();`);
    const result = launch(f, installer, setup, { preload });
    const expected = readJSON(observed);
    if (change === 'abort and reprepare') {
      assert.notEqual(expected.migration.cutover.id, cutover.id);
      assert.notEqual(expected.migration.cutover.attemptId, cutover.attemptId);
    }
    assert.equal(result.status, 2, result.stdout + result.stderr);
    if (change === 'abort and reprepare') assert.ok(result.stdout.includes(message('en', 'local_cutover_attempt_changed')), result.stdout);
    else assert.match(result.stdout, /Local cutover paused\. Close local Cairn sessions, then retry\./u);
    assert.deepEqual(readFileSync(join(f.root, 'installation.json')), readFileSync(observed));
    assert.equal((await installedCutoverState(f.root, expected)).state, 'verified');
    assert.ok(!existsSync(launcherPath(f.root)));
    assert.equal(lstatSync(cache).ino, directory.ino);
    assert.deepEqual(readdirSync(cache), ['saved']);
    assert.equal(lstatSync(file).ino, saved.ino);
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(file), before);
  });
}

for (const condition of ['Linux pending', 'macOS simulated']) {
  test('prepared Codex handoff leaves first opt-in with ' + condition, linux, async t => {
    const f = fixture(t, { both: true });
    if (!f) return;
    let preload;
    if (condition === 'Linux pending') {
      writeFileSync(join(f.parent, 'codex.json'), '{}');
    } else {
      // Stub only the capture module's platform checks. Keep the real Linux
      // locking and cutover implementations, with qualified Codex evidence.
      preload = join(f.parent, 'mac-capture.mjs');
      writeFileSync(preload, `
        import { registerHooks } from 'node:module';
        registerHooks({ load(url, context, next) {
          const module = next(url, context);
          if (!url.endsWith('/lib/local-capture.mjs')) return module;
          return { ...module, source: module.source.toString().replaceAll('process.platform', "'darwin'") };
        } });
        const { captureReady } = await import(${JSON.stringify(join(dirname(installer), '../lib/local-capture.mjs'))});
        const { existsSync } = await import('node:fs');
        const root = ${JSON.stringify(f.root)};
        if (existsSync(root + '/capture/codex/installation.json') &&
            await captureReady(root, [{ client: 'codex' }], {})) throw Error('unexpected automatic eligibility');`);
    }
    operator(f, [...setup, '--no-capture'], { preload });
    const first = operator(f, enableCapture, { preload, code: 2 });
    if (preload) assert.match(first, /Codex format qualification: qualified/u);
    else assert.match(first, /Codex format qualification: pending/u);
    const d = await current(f);
    assert.ok(!d.migration);
    for (const client of ['claude', 'codex']) {
      assert.ok(d.clients[client]);
      assert.equal(readJSON(join(f.root, 'capture', client, 'installation.json')).phase, 'prepared');
    }
    for (let i = 0; i < 2; i++) {
      const output = operator(f, setup, { preload });
      assert.match(output, /Local cutover verified/u);
      assert.match(output, /local-cutover --confirm/u);
      assert.equal((await installedCutoverState(f.root, await current(f))).state, 'verified');
    }
  });
}

async function assertClaudeSaving(f) {
  await active(f);
  assert.equal(readJSON(join(f.root, 'capture-settings.json')).clients.claude.enabled, true);
  const hooks = readFileSync(join(f.home, '.claude/settings.json'), 'utf8');
  assert.match(hooks, /capture-cli\.mjs/u);
  assert.doesNotMatch(hooks, /local-setup-cli/u);
}

for (const plain of [false, true]) test('enable after uninstall of a first opt-out, intervening plain setup ' + plain, linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--no-capture']);
  operator(f, detach);
  if (plain) {
    operator(f, setup);
    await assertCaptureOff(f);
  }
  operator(f, enableCapture);
  await assertClaudeSaving(f);
});

test('uninstall retains a pending first opt-out before npm installed an engine', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const cache = join(f.parent, 'empty-cache');
  mkdirSync(cache, { mode: 0o700 });
  operator(f, [...setup, '--no-capture'], { code: 1, env: { CAIRN_SETUP_NPM_CACHE: cache } });
  assert.equal((await readDescriptor(f.root)).operation.currentOnly, true);
  const first = checkDecisions(f, {}, tools);
  for (const client of tools) {
    checkTool(f, client, false);
    assert.equal(first[client].currentOnly, true);
  }
  operator(f, detach);
  assert.deepEqual(choices(f), first);
  assert.equal((await readDescriptor(f.root)).state, 'uninstalled');
  const saved = readJSON(join(f.root, 'capture-settings.json')).clients.claude;
  assert.equal(saved.currentOnly, true);
  assert.equal(saved.enabled, false);
  operator(f, setup);
  await assertCaptureOff(f);
  const refusal = operator(f, ['config', '--local-capture', 'on'], { code: 2 });
  assert.ok(refusal.includes(screen('local_capture_use_setup')));
  await assertCaptureOff(f);
  checkDecisions(f, first);
  operator(f, printedCommand(refusal, enableCapture));
  await assertClaudeSaving(f);
  checkDecisions(f, first, tools);
  checkTool(f, 'claude', true, { binding: 'armed' });
  checkWaiting(f, 'codex');
});

test('scoped enable after first opt-out requires unscoped setup', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--no-capture']);
  const output = operator(f, [...enableCapture, '--client', 'claude'], { code: 2 });
  assert.ok(output.includes(screen('local_capture_unscoped')), output);
  await assertCaptureOff(f);
});

test('active repair refuses enable after disabling saving', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  await assertClaudeSaving(f);
  operator(f, [...setup, '--no-capture']);
  const output = operator(f, enableCapture, { code: 2 });
  assert.ok(output.includes(screen('local_capture_after_upgrade')), output);
  assert.equal(readJSON(join(f.root, 'capture-settings.json')).clients.claude.enabled, false);
  assert.doesNotMatch(readFileSync(join(f.home, '.claude/settings.json'), 'utf8'), /capture-cli/u);
});

function conversation(f) {
  const session = randomUUID(), transcript = join(f.home, '.claude/projects', session + '.jsonl');
  const command = event => readJSON(nativeFile(f, 'claude')).hooks[event][0].hooks[0].command;
  const fire = (event, source, saved = command(event)) => {
    const input = JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: transcript, source });
    const result = launch(f, '-c', [saved], { node: '/bin/sh', input });
    assert.equal(result.status, 0, result.stderr);
  };
  const say = text => appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
    timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n', { mode: 0o600 });
  writeFileSync(transcript, '', { mode: 0o600 });
  fire('SessionStart', 'startup');
  return { say, fire, stop: command('Stop') };
}

function storedTurns(f, previous = false) {
  const path = previous ? readJSON(join(f.root, 'installation.json')).database.path : readJSON(bindingFile(f, 'claude')).database;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (previous) return db.prepare('SELECT CAST(sealed AS TEXT) AS body FROM raw_parts JOIN raw_messages ' +
      'USING(conversation_id,message_id) WHERE saved=1 ORDER BY ordinal').all().map(row => row.body);
    return db.prepare('SELECT content FROM cairn_raw_messages ORDER BY occurred_at_ms').all().map(row => JSON.parse(row.content));
  } finally { db.close(); }
}

test('enable on an older off preference resumes saving without starting an upgrade', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--client', 'claude']);
  const before = choices(f);
  const chat = conversation(f);
  chat.say('Synthetic first turn');
  chat.fire('Stop');
  assert.deepEqual(storedTurns(f, true), ['Synthetic first turn']);
  operator(f, disableSetup);
  const off = checkDecisions(f, before, tools);
  checkTool(f, 'claude', false, { legacy: 'disabled' });
  checkTool(f, 'codex', false);
  chat.say('Synthetic private turn');
  const output = operator(f, enableCapture);
  assert.ok(output.includes(screen('local_capture_status', 'en', { client: 'Claude Code', state: 'on', reason: 'on' })), output);
  chat.fire('Stop');
  assert.deepEqual(storedTurns(f, true), ['Synthetic first turn']);
  chat.fire('SessionStart', 'resume');
  chat.say('Synthetic later turn');
  chat.fire('Stop');
  assert.deepEqual(storedTurns(f, true), ['Synthetic first turn', 'Synthetic later turn']);
  checkDecisions(f, off, tools);
  checkTool(f, 'claude', true, { legacy: 'active' });
  checkWaiting(f, 'codex');
  assert.ok(!(await current(f)).migration);
  assert.ok(!readdirSync(f.root).some(name => name.startsWith('.cutover-')));
});

test('enable refuses a verified preparation without confirming or changing preferences', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, [...setup, '--client', 'claude']);
  operator(f, [...setup, '--no-capture']);
  assert.match(operator(f, setup), /Local cutover verified/u);
  const output = operator(f, enableCapture, { code: 2 });
  assert.ok(output.includes(screen('local_capture_during_upgrade')), output);
  assert.equal((await installedCutoverState(f.root, await current(f))).state, 'verified');
  assert.equal(readJSON(join(f.root, 'capture-settings.json')).clients.claude.enabled, false);
  assert.doesNotMatch(readFileSync(join(f.home, '.claude/settings.json'), 'utf8'), /capture-cli|local-setup-cli/u);
});

test('plain retry honors config off committed just before exclusive setup lock open', linux, async t => {
  const f = fixture(t, { blocked: true });
  if (!f) return;
  operator(f, [...setup, '--no-capture']);
  operator(f, enableCapture, { code: 2 });
  const native = join(f.home, '.claude/settings.json');
  writeFileSync(native, '{}');
  const settings = join(f.root, 'capture-settings.json');
  assert.equal(readJSON(settings).clients.claude.enabled, true);
  const before = readJSON(join(f.root, 'installation.json'));
  const prior = choices(f);
  const preload = join(f.parent, 'off-before-lock.mjs'), marker = join(f.parent, 'off-result');
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { spawnSync } from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    const open = fs.open;
    fs.open = (path, flags, ...args) => {
      if (path === ${JSON.stringify(join(f.root, '.setup.lock'))} && flags === 'wx') {
        const result = spawnSync(process.execPath, [${JSON.stringify(installer)}, 'config', '--local-capture', 'off', '--lang', 'en'],
          { encoding: 'utf8', timeout: 30000 });
        writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ code: result.status, output: result.stdout,
          clients: JSON.parse(readFileSync(${JSON.stringify(settings)})).clients }), { flag: 'wx' });
      }
      return open(path, flags, ...args);
    };
    syncBuiltinESMExports();`);
  const output = operator(f, setup, { preload });
  const result = readJSON(marker);
  assert.equal(result.code, 0);
  assert.match(result.output, /local capture: off/u);
  assert.ok(output.includes(screen('local_capture_use_setup')), output);
  const after = await readDescriptor(f.root);
  assert.equal(new Date(after.updatedAt).toISOString(), after.updatedAt);
  assert.deepEqual(readFileSync(join(f.root, 'installation.json'), 'utf8'),
    JSON.stringify({ ...before, updatedAt: after.updatedAt }, null, 2) + '\n');
  assert.deepEqual(claude(f).args, vectorArguments(f.root, after.clients.claude.vector));
  assert.deepEqual(checkDecisions(f, prior, tools), result.clients);
  for (const client of tools) checkTool(f, client, false);
  assert.equal(readFileSync(native, 'utf8'), '{}');
  assert.ok(!existsSync((await readDescriptor(f.root)).database.path));
});

function plainRetry(f, files, kept = 'claude', off = []) {
  const before = choices(f);
  const output = operator(f, setup);
  const command = keptCommand(output, kept);
  assert.doesNotMatch(output, /local capture: on|Next:|local-cutover --confirm/u);
  const after = checkDecisions(f, before);
  for (const client of tools) {
    assert.equal(after[client].currentOnly, true);
    if (off.includes(client)) checkTool(f, client, false);
    else checkWaiting(f, client);
  }
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), '{}');
  return command;
}

function assertPlainOff(f, files) {
  const output = operator(f, setup);
  assert.ok(output.endsWith(screen('local_capture_use_setup') + '\n'), output);
  assert.equal(output.split('setup --local ' + LOCAL_CAPTURE_FLAG).length, 2, output);
  assert.doesNotMatch(output, /local capture: on|Next:|local-cutover --confirm/u);
  for (const receipt of Object.values(readJSON(join(f.root, 'capture-settings.json')).clients)) {
    assert.equal(receipt.enabled, false);
    assert.equal(receipt.currentOnly, true);
  }
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), '{}');
}

for (const returning of ['claude', 'codex']) test('plain retry keeps both tools off when ' + returning + ' returns', linux, async t => {
  const f = fixture(t, { both: true, blocked: true });
  if (!f) return;
  const native = [join(f.home, '.claude/settings.json'), join(f.home, '.codex/hooks.json')];
  mkdirSync(f.env.CODEX_HOME, { mode: 0o700 });
  writeFileSync(native[1], '{', { mode: 0o600 });
  operator(f, [...setup, '--no-capture']);
  const blocked = operator(f, enableCapture, { code: 2 });
  assert.ok(blocked.endsWith(screen('local_capture_retry') + '\n'), blocked);
  const settings = join(f.root, 'capture-settings.json');
  for (const client of ['claude', 'codex']) {
    assert.equal(readJSON(settings).clients[client].enabled, true);
    assert.ok(!existsSync(join(f.root, 'capture', client, 'installation.json')));
  }
  for (const file of native) writeFileSync(file, '{}');
  const optedIn = choices(f);
  operator(f, ['config', '--local-capture', 'off', '--client', returning]);
  const off = checkDecisions(f, optedIn, [returning]);
  operator(f, [...detach, '--client', returning]);
  assert.equal(readJSON(settings).clients[returning].enabled, false);
  checkDecisions(f, off);
  const command = plainRetry(f, native, returning === 'claude' ? 'codex' : 'claude', [returning]);
  assert.ok(!existsSync((await readDescriptor(f.root)).database.path));
  operator(f, command);
  checkDecisions(f, off, tools);
  for (const client of tools) checkTool(f, client, true, { binding: 'armed' });
  await assertClaudeSaving(f);
  assert.equal(readJSON(settings).clients.codex.enabled, true);
  assert.match(readFileSync(native[1], 'utf8'), /capture-cli\.mjs/u);
});

test('a failed opt-out supersedes a stale enable through uninstall and plain reinstall', linux, async t => {
  const f = fixture(t, { blocked: true });
  if (!f) return;
  operator(f, [...setup, '--no-capture']);
  operator(f, enableCapture, { code: 2 });
  const receipt = () => readJSON(join(f.root, 'capture-settings.json')).clients.claude;
  assert.equal(receipt().enabled, true);
  assert.ok(!existsSync((await readDescriptor(f.root)).database.path));
  operator(f, detach);
  const native = join(f.home, '.claude/settings.json');
  writeFileSync(native, '{}');
  const state = join(f.parent, 'claude.json');
  writeFileSync(state, JSON.stringify({ failAdds: true }));
  operator(f, [...setup, '--no-capture'], { code: 1 });
  assert.equal((await readDescriptor(f.root)).operation.currentOnly, true);
  assert.equal(receipt().enabled, false);
  writeFileSync(state, '{}');
  operator(f, detach);
  assert.equal(receipt().enabled, false);
  assertPlainOff(f, [native]);
  operator(f, enableCapture);
  await assertClaudeSaving(f);
});

test('disabled prepared installations offer one working manual save instead of a config loop', linux, async t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  writeFileSync(join(f.parent, 'codex.json'), '{}');
  const cache = join(f.parent, 'empty-cache');
  mkdirSync(cache, { mode: 0o700 });
  operator(f, [...setup, '--no-capture'], { code: 1, env: { CAIRN_SETUP_NPM_CACHE: cache } });
  operator(f, detach);
  operator(f, setup);
  const first = operator(f, enableCapture, { code: 2 });
  assert.match(first, /Codex format qualification: pending/u);
  assert.ok(first.endsWith(screen('local_capture_prepared') + '\n'), first);
  const phases = () => ['claude', 'codex'].map(client => readJSON(join(f.root, 'capture', client, 'installation.json')).phase);
  assert.deepEqual(phases(), ['prepared', 'prepared']);
  operator(f, detach);
  assert.deepEqual(phases(), ['disabled', 'disabled']);
  const output = operator(f, enableCapture, { code: 2 });
  assert.ok(output.endsWith(screen('local_capture_disabled_handoff') + '\n'), output);
  assert.doesNotMatch(output, /config --local-capture on|setup --local --capture|Next:|local-cutover --confirm/u);
  assert.deepEqual(phases(), ['disabled', 'disabled']);
  const { args: [entry, ...args] } = claude(f);
  const save = launch(f, entry, args, { input: tool('remember_memory', { content: 'Synthetic orange pier.' }),
    env: { NODE_OPTIONS: '--max-old-space-size=4096' } });
  assert.equal(save.status, 0, save.stderr);
  assert.equal(JSON.parse(JSON.parse(save.stdout).result.content[0].text).ok, true);
});

test('explicit capture fails when config turns saving off before the second root lock', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const preload = join(f.parent, 'second-lock.mjs'), marker = join(f.parent, 'config-result');
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { spawnSync } from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    const open = fs.open;
    let count = 0;
    fs.open = (path, flags, ...args) => {
      if (path === ${JSON.stringify(join(f.root, '.setup.lock'))} && flags === 'wx' && ++count === 2) {
        const before = JSON.parse(readFileSync(${JSON.stringify(settingsFile(f))})).clients;
        const result = spawnSync(process.execPath, [${JSON.stringify(installer)}, 'config', '--local-capture', 'off', '--lang', 'en'],
          { encoding: 'utf8', timeout: 30000 });
        writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ code: result.status, output: result.stdout, before }), { flag: 'wx' });
      }
      return open(path, flags, ...args);
    };
    syncBuiltinESMExports();`);
  const output = operator(f, enableCapture, { preload, code: 2 });
  assert.equal(readJSON(marker).code, 0);
  assert.match(readJSON(marker).output, /local capture: off/u);
  assert.ok(output.endsWith(screen('local_capture_legacy_off') + '\n'), output);
  const disclosure = screen('local_capture_setup_notice', 'en', { client: 'Claude Code' });
  assert.ok(output.includes(disclosure), output);
  assert.doesNotMatch(output.replace(disclosure, ''), /Next:|setup --local --capture/u);
  const off = checkDecisions(f, readJSON(marker).before, tools);
  checkTool(f, 'claude', false, { legacy: 'disabled' });
  checkTool(f, 'codex', false);
  assert.equal(readJSON(join(f.root, 'capture-settings.json')).clients.claude.enabled, false);
  assert.equal(readJSON(join(f.root, 'capture/claude/installation.json')).phase, 'disabled');
  assert.doesNotMatch(readFileSync(join(f.home, '.claude/settings.json'), 'utf8'), /capture-cli|local-setup-cli/u);
  const command = printedCommand(output, ['config', '--local-capture', 'on']);
  assert.match(operator(f, command), /local capture: on/u);
  checkDecisions(f, off, tools);
  checkTool(f, 'claude', true, { legacy: 'active' });
  checkWaiting(f, 'codex');
});

async function returningCommand(f, client, original) {
  const output = operator(f, setup);
  const descriptor = await active(f);
  assert.equal(descriptor.state, 'installed');
  assert.equal(descriptor.operation, null);
  for (const [name, registration] of [['claude', claude(f)], ['codex', await codex(f)]]) {
    assert.deepEqual([...registration.args], vectorArguments(f.root, descriptor.clients[name].vector));
    checkTool(f, name, true, name === client ? { binding: 'staged', retry: true } : { binding: 'armed' });
  }
  assert.equal(choices(f)[client].decision, original.decision);
  assert.equal(choices(f)[client].enabled, original.enabled);
  assert.doesNotMatch(output, /Conversation saving is off\.|\/hooks|Restart your/u);
  return keptCommand(output, client);
}

function resumeBoth(f, command) {
  const before = choices(f);
  operator(f, command);
  checkDecisions(f, before, tools);
  for (const client of tools) checkTool(f, client, true, { binding: 'armed' });
}

test('an active first opt-in cannot restart a detached binding on plain setup', linux, async t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, disableSetup);
  operator(f, enableCapture);
  await assertClaudeSaving(f);
  const before = choices(f);
  operator(f, [...detach, '--client', 'claude']);
  const command = await returningCommand(f, 'claude', before.claude);
  checkDecisions(f, before);
  resumeBoth(f, command);
  await assertClaudeSaving(f);
});

test('explicit capture cannot succeed on a preview, a missing tool or a declined connection', linux, t => {
  const f = fixture(t);
  if (!f) return;
  const preview = operator(f, [...enableCapture, '--dry-run'], { code: 2 });
  assert.ok(preview.includes(screen('local_capture_preview')), preview);
  const entry = join(f.parent, 'decline.mjs');
  writeFileSync(entry, `
    import { main } from ${JSON.stringify(join(dirname(installer), '../lib/setup.mjs'))};
    process.exitCode = await main(process.argv.slice(2), { interactive: true, prompt: async () => 'n' });`);
  const declined = operator(f, enableCapture, { entry, code: 2 });
  assert.ok(declined.includes(screen('local_capture_no_clients')), declined);
  const empty = join(f.parent, 'empty-bin');
  mkdirSync(empty, { mode: 0o700 });
  const missing = launch(f, installer, [...enableCapture, '--lang', 'en'], { env: { PATH: empty } });
  assert.equal(missing.status, 2, missing.stdout + missing.stderr);
  assert.ok(missing.stdout.includes(screen('clients_missing')), missing.stdout);
  assert.ok(!existsSync(join(f.root, 'installation.json')));
});

test('an explicit engine retry keeps the capture flag and has one next step', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  const cache = join(f.parent, 'empty-cache');
  mkdirSync(cache, { mode: 0o700 });
  const output = operator(f, enableCapture, { code: 1, env: { CAIRN_SETUP_NPM_CACHE: cache } });
  assert.ok(output.endsWith(screen('local_capture_engine_retry') + '\n'), output);
  assert.equal(output.split('npx @cairn-ink/memory setup --local').length, 2, output);
  operator(f, enableCapture);
  assert.equal(readJSON(join(f.root, 'capture/claude/installation.json')).phase, 'active');
});

const disableSetup = [...setup, '--no-capture'];
const disableConfig = ['config', '--local-capture', 'off'];
const settingsFile = f => join(f.root, 'capture-settings.json');
const nativeFile = (f, client) => join(f.home, client === 'claude' ? '.claude/settings.json' : '.codex/hooks.json');
function bindingFile(f, client) {
  const directory = join(f.root, 'capture', client);
  const generations = readdirSync(directory).filter(name => name.startsWith('core-'));
  assert.equal(generations.length, 1);
  return join(directory, generations[0], 'binding.json');
}
const tools = ['claude', 'codex'];
const choices = f => readJSON(settingsFile(f)).clients;
const toolName = client => client === 'claude' ? 'Claude Code' : 'Codex';

function checkDecisions(f, before, changed = []) {
  const after = choices(f);
  assert.deepEqual(Object.keys(after).sort(), tools);
  for (const client of tools) {
    const token = after[client].decision;
    if (changed.includes(client)) {
      assert.match(token, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
      assert.notEqual(token, before[client]?.decision, client);
    } else assert.equal(token, before[client]?.decision, client);
  }
  return after;
}

// An affirmative preference can coexist with an unpublished binding.
function checkTool(f, client, enabled, { retry, binding, legacy = binding && 'disabled',
  hooks = binding === 'armed' ? 'current' : legacy === 'active' ? 'previous' : undefined } = {}) {
  const entry = choices(f)[client];
  assert.equal(entry.enabled, enabled, client);
  assert.equal(entry.retry, retry, client);
  const dir = join(f.root, 'capture', client);
  const record = join(dir, 'installation.json');
  assert.equal(existsSync(record) ? readJSON(record).phase : undefined, legacy, client);
  const generations = existsSync(dir) ? readdirSync(dir).filter(name => name.startsWith('core-')) : [];
  assert.deepEqual(generations.map(name => readJSON(join(dir, name, 'binding.json')).phase), binding ? [binding] : [], client);
  const path = nativeFile(f, client);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  assert.equal(/capture-cli\.mjs/u.test(text), hooks === 'current', client);
  assert.equal(/local-setup-cli/u.test(text), hooks === 'previous', client);
}

// An explicit on without --client also answers for a tool that was never
// connected. It waits for its own request and does not count as off.
const checkWaiting = (f, client) => checkTool(f, client, true, { retry: true });

function printedCommand(output, args) {
  const commands = output.split('\n').filter(line => line.startsWith('npx '));
  assert.deepEqual(commands, ['npx @cairn-ink/memory ' + args.join(' ')], output);
  return commands[0].split(' ').slice(2);
}

function confirmCommand(output) {
  const commands = output.split('\n').filter(line => line.startsWith('npx '));
  assert.deepEqual(commands, ['npx @cairn-ink/memory local-cutover --confirm', 'npx @cairn-ink/memory local-cutover --abort']);
  return commands[0].split(' ').slice(2);
}

function keptCommand(output, client) {
  const command = printedCommand(output, enableCapture);
  const notice = screen('local_saving_kept', 'en', { client: toolName(client) });
  assert.ok(output.endsWith(notice + '\nnpx @cairn-ink/memory ' + command.join(' ') + '\n'), output);
  assert.equal(output.split('setup --local ' + LOCAL_CAPTURE_FLAG).length, 2, output);
  return command;
}

function checkSaving(f, client, enabled) {
  assert.equal(readJSON(settingsFile(f)).clients[client].enabled, enabled);
  assert.equal(readJSON(bindingFile(f, client)).phase, enabled ? 'armed' : 'staged');
  assert.equal(/capture-cli\.mjs|local-setup-cli/u.test(readFileSync(nativeFile(f, client), 'utf8')), enabled);
}

for (const client of ['claude', 'codex']) test('returning with malformed hooks cannot authorize plain repair for ' + client, linux, async t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, disableSetup);
  operator(f, enableCapture);
  const original = choices(f);
  operator(f, [...detach, '--client', client]);
  const offered = await returningCommand(f, client, original[client]);
  checkDecisions(f, original);
  const path = nativeFile(f, client), before = readFileSync(path);
  writeFileSync(path, '{');
  operator(f, offered, { code: 2 });
  assert.ok((await current(f)).clients[client]);
  assert.equal(readJSON(settingsFile(f)).clients[client].enabled, true);
  assert.equal(readJSON(bindingFile(f, client)).phase, 'staged');
  writeFileSync(path, before);
  const failed = choices(f);
  const command = await returningCommand(f, client, original[client]);
  checkDecisions(f, failed);
  resumeBoth(f, command);
});

test('one disabled client gets one next step while its peer stays armed', linux, t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, setup);
  operator(f, [...disableConfig, '--client', 'claude']);
  const output = operator(f, enableCapture, { code: 2 });
  checkSaving(f, 'claude', false);
  checkSaving(f, 'codex', true);
  assert.match(output, /Claude Code local capture: off/u);
  assert.doesNotMatch(output, /\/hooks|Restart your|Conversation saving is off\./u);
  assert.equal(output.replace(/\s+/gu, ' ').split('save individual memories').length, 2);
});

function removeReportedLock(f, args) {
  const lock = join(f.root, '.setup.lock');
  const before = readFileSync(lock);
  const output = operator(f, args, { code: 2 });
  assert.ok(output.includes(screen('local_lock_stale')), output);
  const commands = output.split('\n').filter(line => line.startsWith('rm ') || line.startsWith('npx '));
  assert.deepEqual(commands, ['rm -- ' + shellArgument(lock)]);
  assert.deepEqual(readFileSync(lock), before);
  const removed = launch(f, '-c', [commands[0]], { node: '/bin/sh', env: { PATH: '/usr/bin:/bin' } });
  assert.equal(removed.status, 0, removed.stderr);
  assert.ok(!existsSync(lock));
}

for (const optOut of [true, false]) for (const args of [disableSetup, disableConfig]) {
  for (const stage of ['preference', 'binding', 'native']) for (const kill of [false, true]) {
    test('interrupted disable ' + [args[0], optOut, stage, kill ? 'kill' : 'error'].join(' '), linux, t => {
      const both = args === disableConfig;
      const f = fixture(t, { both });
      if (!f) return;
      if (optOut) operator(f, disableSetup);
      operator(f, optOut ? enableCapture : setup);
      const paths = { preference: settingsFile(f), binding: bindingFile(f, 'claude'), native: nativeFile(f, 'claude') };
      const snapshot = () => Object.values(paths).map(path => readFileSync(path));
      const before = snapshot();
      const chat = kill && conversation(f);
      const prior = kill && choices(f);
      const preload = join(f.parent, 'interrupt.mjs'), marker = join(f.parent, 'reached');
      writeFileSync(preload, `
        import fs from 'node:fs/promises';
        import { writeFileSync } from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const rename = fs.rename;
        fs.rename = async (from, to) => {
          if (to !== ${JSON.stringify(paths[stage])}) return rename(from, to);
          writeFileSync(${JSON.stringify(marker)}, 'reached');
          if (!${kill}) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
          await rename(from, to);
          process.kill(process.pid, 'SIGKILL');
        };
        syncBuiltinESMExports();`);
      const result = launch(f, installer, [...args, '--lang', 'en'], { preload });
      assert.ok(existsSync(marker), result.stdout + result.stderr);
      if (kill) assert.equal(result.signal, 'SIGKILL');
      else assert.ok(result.status > 0, result.stdout);
      if (!kill && stage === 'preference') {
        assert.doesNotMatch(result.stdout, /capture: off|saving is off/iu);
        assert.deepEqual(snapshot(), before);
        operator(f, setup);
        checkSaving(f, 'claude', true);
        if (both) checkSaving(f, 'codex', true);
        return;
      }
      assert.equal(readJSON(paths.preference).clients.claude.enabled, false);
      assert.equal(readJSON(paths.binding).phase, stage === 'preference' || stage === 'binding' && !kill ? 'armed' : 'staged');
      if (kill) {
        const off = checkDecisions(f, prior, tools);
        checkTool(f, 'claude', false, { binding: stage === 'preference' ? 'armed' : 'staged',
          hooks: stage === 'native' ? 'none' : 'current' });
        checkTool(f, 'codex', false, both ? { binding: 'armed' } : {});
        chat.say('Synthetic interrupted turn');
        chat.fire('Stop', undefined, chat.stop);
        assert.deepEqual(storedTurns(f), []);
        removeReportedLock(f, setup);
        operator(f, setup);
        chat.fire('Stop', undefined, chat.stop);
        assert.deepEqual(storedTurns(f), []);
        checkDecisions(f, off);
        checkTool(f, 'claude', false, { binding: 'staged' });
        checkTool(f, 'codex', false, both ? { binding: 'staged' } : {});
      } else operator(f, setup);
      checkSaving(f, 'claude', false);
      if (both) checkSaving(f, 'codex', false);
    });
  }
}

function homeSnapshot(f) {
  return readdirSync(f.home, { recursive: true }).sort().map(name => {
    const path = join(f.home, name);
    const stat = lstatSync(path);
    return [name, stat.ino, stat.mode, stat.mtimeMs, stat.isSymbolicLink() ? readlinkSync(path)
      : stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null];
  });
}

// Replacing the settings file and creating/removing the setup lock touch
// the parent directory's mtime. Keep its inode and mode and every other row.
function pendingHome(f, includeSettings = false) {
  return homeSnapshot(f).filter(([name]) => includeSettings || join(f.home, name) !== settingsFile(f))
    .map(row => {
      if (join(f.home, row[0]) === f.root) row[3] = null;
      return row;
    });
}

function checkPendingHome(f, before, includeSettings = false) {
  const after = pendingHome(f, includeSettings);
  assert.equal(after.length, before.length);
  for (const [index, row] of before.entries()) assert.deepEqual(after[index], row, row[0]);
}

function pendingOff(f, args, { code = 0, lang = 'en', scope } = {}) {
  const before = pendingHome(f);
  const expected = existsSync(settingsFile(f)) ? readJSON(settingsFile(f)) : { version: 1, clients: {} };
  const descriptor = readJSON(join(f.root, 'installation.json'));
  const covered = scope ? [scope] : tools;
  const result = launch(f, installer, [...args, ...(scope ? ['--client', scope] : []), '--lang', lang]);
  assert.equal(result.status, code, result.stdout + result.stderr);
  checkPendingHome(f, before);
  const after = checkDecisions(f, expected.clients, covered);
  for (const name of covered) {
    const receipt = expected.clients[name] ??= { enabled: true, noticed: false,
      engineId: descriptor.migration.sourceEngineId, node: descriptor.node,
      ...(!descriptor.clients[name] && { placeholder: true }) };
    receipt.enabled = false;
    receipt.decision = after[name].decision;
    delete receipt.retry;
  }
  assert.equal(lstatSync(settingsFile(f)).mode & 0o777, 0o600);
  assert.equal(readFileSync(settingsFile(f), 'utf8'), JSON.stringify(expected, null, 2) + '\n');
  return result.stdout;
}

function alreadyOff(f, scope) {
  const output = pendingOff(f, disableSetup, { scope });
  assert.ok(output.includes('Local cutover verified. Confirm to switch clients and remove the legacy store and migration backup.'), output);
  const command = confirmCommand(output);
  const status = pendingOff(f, disableConfig, { scope });
  assert.equal(status, screen('local_capture_status', 'en', { client: toolName(scope ?? 'claude'), state: 'off', reason: 'off' }) + '\n');
  return command;
}

const legacyEntry = fileURLToPath(new URL('./legacy-setup.mjs', import.meta.url));

for (const initial of [false, true]) test('pending upgrade with saving never on, first opt-out ' + initial, linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, disableSetup, { entry: initial ? installer : legacyEntry });
  const { args: [entry, ...args] } = claude(f);
  const write = launch(f, entry, args, { input: tool('remember_memory', { content: 'Synthetic amber bay.' }),
    env: { NODE_OPTIONS: '--max-old-space-size=4096' } });
  assert.equal(write.status, 0, write.stderr);
  assert.equal(JSON.parse(JSON.parse(write.stdout).result.content[0].text).ok, true);
  assert.match(operator(f, prepare), /Local cutover verified/u);
  const command = alreadyOff(f);
  const off = choices(f);
  operator(f, command);
  operator(f, setup);
  await active(f);
  checkDecisions(f, off);
  for (const client of tools) checkTool(f, client, false);
  const receipt = readJSON(settingsFile(f)).clients.claude;
  assert.equal(receipt.enabled, false);
  assert.equal(Boolean(receipt.currentOnly), initial);
  const path = nativeFile(f, 'claude');
  if (existsSync(path)) assert.doesNotMatch(readFileSync(path, 'utf8'), /capture-cli|local-setup-cli/u);
});

for (const bothOn of [false, true]) test('pending upgrade scopes disable to one tool, both on ' + bothOn, linux, async t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, setup, { entry: legacyEntry });
  if (!bothOn) operator(f, [...disableConfig, '--client', 'codex']);
  assert.match(operator(f, setup), /Local cutover verified/u);
  if (!bothOn) alreadyOff(f, 'codex');
  let commands;
  for (const args of [disableSetup, disableConfig]) {
    const output = pendingOff(f, args, { scope: 'claude', code: 2 });
    commands = output.split('\n').filter(line => line.startsWith('npx '));
    assert.deepEqual(commands, ['npx @cairn-ink/memory local-cutover --abort',
      'npx @cairn-ink/memory setup --local --no-capture --client claude']);
  }
  const recorded = choices(f);
  operator(f, commands[0].split(' ').slice(2));
  checkDecisions(f, recorded);
  checkTool(f, 'claude', false, { legacy: 'disabled' });
  operator(f, commands[1].split(' ').slice(2));
  const off = checkDecisions(f, recorded, ['claude']);
  const verified = operator(f, setup);
  assert.match(verified, /Local cutover verified/u);
  operator(f, confirmCommand(verified));
  await active(f);
  checkDecisions(f, off);
  checkTool(f, 'claude', false, { legacy: 'disabled' });
  checkTool(f, 'codex', bothOn, bothOn ? { binding: 'armed' } : { legacy: 'disabled' });
  const { clients } = readJSON(settingsFile(f));
  assert.equal(clients.claude.enabled, false);
  assert.doesNotMatch(readFileSync(nativeFile(f, 'claude'), 'utf8'), /capture-cli|local-setup-cli/u);
  if (bothOn) checkSaving(f, 'codex', true);
  else {
    assert.equal(clients.codex.enabled, false);
    assert.doesNotMatch(readFileSync(nativeFile(f, 'codex'), 'utf8'), /capture-cli|local-setup-cli/u);
  }
});

test('pending upgrade checks the saved record and the preference independently', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup, { entry: legacyEntry });
  assert.match(operator(f, setup), /Local cutover verified/u);
  const { maintenance } = await installedCutoverState(f.root, await current(f));
  const saved = join(maintenance, 'claude.json');
  const settings = readFileSync(settingsFile(f));
  unlinkSync(settingsFile(f));
  const refusal = pendingOff(f, disableSetup, { code: 2 });
  assert.ok(refusal.includes(screen('local_disable_abort')), refusal);
  assert.deepEqual(refusal.split('\n').filter(line => line.startsWith('npx ')),
    ['npx @cairn-ink/memory local-cutover --abort', 'npx @cairn-ink/memory setup --local --no-capture']);
  unlinkSync(saved);
  writeFileSync(settingsFile(f), '{');
  const invalid = pendingHome(f, true);
  operator(f, disableSetup, { code: 2 });
  checkPendingHome(f, invalid, true);
  assert.equal(readFileSync(settingsFile(f), 'utf8'), '{');
  writeFileSync(settingsFile(f), settings, { mode: 0o600 });
  assert.equal(choices(f).claude.enabled, true);
  const output = pendingOff(f, disableSetup);
  assert.match(output, /Local cutover verified/u);
  checkTool(f, 'claude', false, { legacy: 'disabled', hooks: 'previous' });
  checkTool(f, 'codex', false);
});

for (const optOut of [true, false]) for (const started of [false, true]) {
  test('pending upgrade guides disable ' + [optOut, started].join(' '), linux, async t => {
    const f = fixture(t);
    if (!f) return;
    if (optOut) {
      operator(f, disableSetup);
      const { args: [entry, ...args] } = claude(f);
      const write = launch(f, entry, args, { input: tool('remember_memory', { content: 'Synthetic violet pier.' }),
        env: { NODE_OPTIONS: '--max-old-space-size=4096' } });
      assert.equal(write.status, 0, write.stderr);
      assert.equal(JSON.parse(JSON.parse(write.stdout).result.content[0].text).ok, true);
      operator(f, enableCapture, { code: 2 });
    } else {
      operator(f, [...setup, '--client', 'claude']);
      assert.equal(readJSON(join(f.root, 'capture/claude/installation.json')).phase, 'active');
    }
    const verified = operator(f, setup);
    assert.match(verified, /Local cutover verified/u);
    const state = () => current(f).then(d => installedCutoverState(f.root, d));
    assert.equal((await state()).state, 'verified');
    if (started) {
      const entry = join(f.parent, 'interrupt-confirm.mjs');
      writeFileSync(entry, `
        import { main } from ${JSON.stringify(join(dirname(installer), '../lib/setup.mjs'))};
        import { cutoverImport } from ${JSON.stringify(join(dirname(installer), '../lib/local-cutover-runtime.mjs'))};
        const { withWriteObserver } = await cutoverImport('state');
        import { readFileSync } from 'node:fs';
        await withWriteObserver(({ path }) => {
          if (path.endsWith('/activation.json') && JSON.parse(readFileSync(path)).phase === 'sealed')
            process.kill(process.pid, 'SIGKILL');
        }, () => main(process.argv.slice(2)));`);
      const result = launch(f, entry, confirmCommand(verified));
      assert.equal(result.signal, 'SIGKILL', result.stdout + result.stderr);
      assert.equal((await state()).receipt.phase, 'sealed');
      removeReportedLock(f, disableSetup);
    }
    let commands;
    for (const args of [disableSetup, disableConfig]) for (const lang of ['en', 'zh']) {
      const output = pendingOff(f, args, { code: 2, lang });
      commands = output.split('\n').filter(line => line.startsWith('npx '));
      assert.deepEqual(commands, (started ? [confirm, disableConfig] : [['local-cutover', '--abort'], disableSetup])
        .map(parts => 'npx @cairn-ink/memory ' + parts.join(' ')));
      assert.ok(output.includes(screen(started ? 'local_disable_finish' : 'local_disable_abort', lang)));
    }
    const recorded = choices(f);
    operator(f, commands[0].split(' ').slice(2));
    checkDecisions(f, recorded);
    const stopped = started ? { binding: 'staged' } : { legacy: 'disabled' };
    checkTool(f, 'claude', false, stopped);
    operator(f, commands[1].split(' ').slice(2));
    const off = checkDecisions(f, recorded, tools);
    for (const retry of [false, true]) {
      if (retry) operator(f, setup);
      checkDecisions(f, off);
      checkTool(f, 'claude', false, stopped);
      checkTool(f, 'codex', false);
      assert.equal(readJSON(settingsFile(f)).clients.claude.enabled, false);
      const path = nativeFile(f, 'claude');
      if (existsSync(path)) assert.doesNotMatch(readFileSync(path, 'utf8'), /capture-cli|local-setup-cli/u);
    }
  });
}

test('explicit capture fails when config turns saving off before the first root lock', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, disableSetup);
  const native = nativeFile(f, 'claude');
  mkdirSync(dirname(native), { recursive: true, mode: 0o700 });
  writeFileSync(native, '{', { mode: 0o600 });
  operator(f, enableCapture, { code: 2 });
  writeFileSync(native, '{}');
  assert.equal(readJSON(settingsFile(f)).clients.claude.enabled, true);
  const preload = join(f.parent, 'first-lock.mjs'), marker = join(f.parent, 'config-result');
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { spawnSync } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const open = fs.open;
    let count = 0;
    fs.open = (path, flags, ...args) => {
      if (path === ${JSON.stringify(join(f.root, '.setup.lock'))} && flags === 'wx' && ++count === 1) {
        const result = spawnSync(process.execPath, [${JSON.stringify(installer)}, 'config', '--local-capture', 'off', '--lang', 'en'],
          { encoding: 'utf8', timeout: 30000 });
        writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ code: result.status, output: result.stdout }), { flag: 'wx' });
      }
      return open(path, flags, ...args);
    };
    syncBuiltinESMExports();`);
  const output = operator(f, enableCapture, { preload, code: 2 });
  assert.equal(readJSON(marker).code, 0);
  assert.match(readJSON(marker).output, /local capture: off/u);
  assert.ok(output.includes(screen('local_capture_use_setup')), output);
  assert.equal(readJSON(settingsFile(f)).clients.claude.enabled, false);
  assert.equal(readFileSync(native, 'utf8'), '{}');
  assert.ok(!(await current(f)).migration);
});

const purgeAll = [...detach, '--purge-config'];
const purgeFile = f => join(f.root, 'purged.json');
test('one-run config off keeps the serving store intact and refuses on', linux, async t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, setup);
  await active(f);
  const database = claude(f).args[2];
  const snapshot = () => [lstatSync(database).ino, readFileSync(database)];
  const before = snapshot();
  operator(f, disableConfig);
  for (const client of ['claude', 'codex']) checkSaving(f, client, false);
  const output = operator(f, ['config', '--local-capture', 'on'], { code: 2 });
  assert.ok(output.includes(screen('local_capture_upgrade_on_unavailable')), output);
  assert.deepEqual(snapshot(), before);
});

for (const history of ['default', 'initial off', 'initial off then config off']) {
  test('one-run purge and reinstall remembers ' + history, linux, async t => {
    const f = fixture(t);
    if (!f) return;
    const restricted = history !== 'default';
    if (restricted) operator(f, disableSetup);
    operator(f, restricted ? enableCapture : setup);
    const descriptor = await active(f);
    if (history.endsWith('config off')) operator(f, disableConfig);
    const database = claude(f).args[2], before = readFileSync(database);
    const maintenance = join(f.root, '.cutover-' + descriptor.migration.cutover.id);
    const temp = join(maintenance, 'launcher-' + randomUUID() + '.tmp');
    writeFileSync(temp, launcherSource, { mode: 0o600 });
    const prior = history === 'initial off' ? choices(f) : null;
    operator(f, purgeAll);
    for (const path of [launcherPath(f.root), join(maintenance, 'launcher.json'), temp]) assert.ok(!existsSync(path));
    assert.doesNotMatch(readFileSync(purgeFile(f), 'utf8'), /core-local\.mjs|launcher\.json/u);
    assert.deepEqual(readFileSync(database), before);
    let command = restricted ? enableCapture : setup;
    if (prior) {
      command = keptCommand(operator(f, setup), 'claude');
      checkDecisions(f, prior);
      checkTool(f, 'claude', true, { retry: true });
      checkWaiting(f, 'codex');
    } else if (restricted) {
      const output = operator(f, setup);
      assert.ok(output.includes(screen('local_capture_use_setup')), output);
      assert.equal(readJSON(settingsFile(f)).clients.claude.enabled, false);
      assert.doesNotMatch(readFileSync(nativeFile(f, 'claude'), 'utf8'), /capture-cli|local-setup-cli/u);
    }
    operator(f, command);
    await assertClaudeSaving(f);
    const resumed = history === 'initial off' && checkDecisions(f, prior, tools);
    if (resumed) {
      checkTool(f, 'claude', true, { binding: 'armed' });
      checkWaiting(f, 'codex');
    }
    const second = claude(f).args[2];
    assert.notEqual(second, database);
    const removed = operator(f, purgeAll);
    const status = operator(f, ['status']);
    for (const path of [database, second]) {
      assert.ok(removed.includes(path), removed);
      assert.ok(status.includes(path), status);
    }
    assert.deepEqual(readFileSync(database), before);
    assert.equal(readJSON(purgeFile(f)).stores.length, 2);
    if (resumed) {
      checkDecisions(f, resumed);
      for (const { retained } of readJSON(purgeFile(f)).stores) {
        const archived = { root: retained };
        assert.equal(readJSON(bindingFile(archived, 'claude')).phase, 'staged');
        assert.equal(readJSON(join(retained, 'capture/claude/installation.json')).phase, 'disabled');
      }
      checkTool(f, 'claude', true);
      checkWaiting(f, 'codex');
    }
  });
}

test('one-run purge checks launcher ownership and temporary names before detach', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const descriptor = await active(f);
  const path = launcherPath(f.root);
  const temp = join(f.root, '.cutover-' + descriptor.migration.cutover.id, 'launcher-not-a-uuid.tmp');
  writeFileSync(temp, launcherSource, { mode: 0o600 });
  operator(f, purgeAll, { code: 2 });
  assert.ok(claude(f));
  unlinkSync(temp);
  unlinkSync(path);
  writeFileSync(path, launcherSource, { mode: 0o600 });
  operator(f, purgeAll, { code: 2 });
  assert.ok(claude(f));
  checkSaving(f, 'claude', true);
  assert.deepEqual(await current(f), descriptor);
});

for (const name of ['core-local.mjs', 'launcher.json', 'purged.json']) {
  test('one-run purge resumes after kill at ' + name, linux, async t => {
    const f = fixture(t);
    if (!f) return;
    operator(f, setup);
    await active(f);
    const database = claude(f).args[2], before = readFileSync(database);
    const preload = join(f.parent, 'kill.mjs');
    writeFileSync(preload, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const stop = path => { if (path.endsWith('/' + ${JSON.stringify(name)})) process.kill(process.pid, 'SIGKILL'); };
      const { unlinkSync, promises } = fs, { unlink, rename } = promises;
      fs.unlinkSync = path => { unlinkSync(path); stop(path); };
      promises.unlink = async path => { await unlink(path); stop(path); };
      promises.rename = async (from, to) => { await rename(from, to); stop(to); };
      syncBuiltinESMExports();`);
    const failed = launch(f, installer, purgeAll, { preload });
    assert.equal(failed.signal, 'SIGKILL', failed.stdout + failed.stderr);
    operator(f, purgeAll);
    assert.ok(operator(f, ['status']).includes(database));
    assert.deepEqual(readFileSync(database), before);
    assert.ok(!existsSync(launcherPath(f.root)));
    assert.ok(!existsSync(join(f.root, 'installation.json')));
  });
}

test('one-run reinstall excludes forgotten fork text but captures a startup turn', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  await active(f);
  const content = 'Synthetic violet skyway ' + randomUUID();
  const { args: [entry, ...args] } = claude(f);
  function call(name, values) {
    const result = launch(f, entry, args, { input: tool(name, values) });
    assert.equal(result.status, 0, result.stderr);
    const reply = JSON.parse(JSON.parse(result.stdout).result.content[0].text);
    assert.equal(reply.ok, true);
    return reply.value;
  }
  try {
    const { id, revision } = call('remember_memory', { content }).memory;
    assert.equal(call('forget_memory', { memoryId: id, expectedRevision: revision }).forgotten, true);
  } finally { operator(f, ['daemon', 'stop', '--local']); }
  const original = new DatabaseSync(args[1], { readOnly: true });
  try {
    assert.equal(original.prepare('SELECT count(*) AS n FROM cairn_memories WHERE instr(body, ?)').get(content).n, 0);
  } finally { original.close(); }
  operator(f, purgeAll);
  operator(f, setup);
  await active(f);
  const database = claude(f).args[2];
  assert.notEqual(database, args[1]);
  function rows() {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) {
        const query = db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"');
        query.setReadBigInts(true);
        for (const row of query.iterate()) for (const value of Object.values(row)) {
          if (typeof value === 'string' || value instanceof Uint8Array) assert.ok(!Buffer.from(value).includes(content), name);
        }
      }
      return db.prepare('SELECT content FROM cairn_raw_messages').all().map(row => JSON.parse(row.content));
    } finally { db.close(); }
  }
  assert.deepEqual(rows(), []);
  const fresh = 'Synthetic amber lighthouse ' + randomUUID();
  for (const source of ['fork', 'startup']) {
    const session = randomUUID(), transcript = join(f.home, '.claude/projects', session + '.jsonl');
    const hook = event => {
      const command = readJSON(nativeFile(f, 'claude')).hooks[event][0].hooks[0].command;
      const input = JSON.stringify({ hook_event_name: event, source, session_id: session, transcript_path: transcript });
      const result = launch(f, '-c', [command], { node: '/bin/sh', input });
      assert.equal(result.status, 0, result.stderr);
    };
    hook('SessionStart');
    writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
      timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: source === 'fork' ? content : fresh }] } }) + '\n',
    { mode: 0o600 });
    hook('Stop');
    assert.deepEqual(rows(), source === 'fork' ? [] : [fresh]);
  }
});

for (const locked of [false, true]) test('kept location refusal ' + (locked ? 'under lock after deletion' : 'before preview with files'), linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const database = claude(f).args[2];
  operator(f, purgeAll);
  const alias = join(f.parent, 'new-parent');
  const candidate = locked ? join(alias, database.split('/').at(-1)) : database;
  if (locked) unlinkSync(database);
  const before = () => [readFileSync(purgeFile(f)), readFileSync(join(f.home, '.claude.json')),
    readdirSync(f.root).sort(), readdirSync(dirname(database)).sort()];
  const original = before();
  const preload = join(f.parent, 'redirect.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.open;
    fs.open = async (path, flags, ...args) => {
      if (path === ${JSON.stringify(join(f.root, '.setup.lock'))} && flags === 'wx') {
        if (!${locked}) process.exit(90);
        await fs.symlink(${JSON.stringify(dirname(database))}, ${JSON.stringify(alias)});
      }
      return open(path, flags, ...args);
    };
    syncBuiltinESMExports();`);
  const lang = locked ? 'zh' : 'en';
  const result = launch(f, installer, [...setup, '--db', candidate, '--lang', lang, ...(locked ? [] : ['--dry-run'])], { preload });
  assert.equal(result.status, 2, result.stdout);
  assert.equal(existsSync(alias), locked);
  assert.ok(result.stdout.includes(screen('local_location_used', lang)), result.stdout);
  assert.deepEqual(before(), original);
  assert.equal(claude(f), undefined);
  assert.ok(!existsSync(join(f.root, 'installation.json')));
  if (!locked) {
    const env = { CAIRN_MEMORY_HOME: join(f.home, 'other') };
    for (const command of [setup, ['status'], detach]) operator(f, command, { env });
    assert.equal(readJSON(join(env.CAIRN_MEMORY_HOME, 'installation.json')).state, 'uninstalled');
  }
});

test('plain reattach finishes a pending registration without arming capture', linux, async t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, disableSetup);
  operator(f, enableCapture);
  const original = choices(f);
  operator(f, detach);
  const path = nativeFile(f, 'claude'), before = readFileSync(path);
  writeFileSync(path, '{');
  operator(f, enableCapture, { code: 2 });
  assert.equal((await current(f)).state, 'pending');
  const pending = checkDecisions(f, original, ['codex']);
  checkTool(f, 'codex', true, { binding: 'armed' });
  writeFileSync(path, before);
  const command = await returningCommand(f, 'claude', original.claude);
  checkDecisions(f, pending);
  resumeBoth(f, command);
});

test('one-run purge rejects an extra valid maintenance name created during detach', linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const descriptor = await active(f);
  const maintenance = join(f.root, '.cutover-' + descriptor.migration.cutover.id);
  const extra = join(maintenance, 'launcher-' + randomUUID() + '.tmp');
  const preload = join(f.parent, 'extra.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const unlink = fs.unlinkSync;
    fs.unlinkSync = path => {
      unlink(path);
      if (path === ${JSON.stringify(launcherPath(f.root))})
        fs.writeFileSync(${JSON.stringify(extra)}, 'extra', { mode: 0o600 });
    };
    syncBuiltinESMExports();`);
  operator(f, purgeAll, { preload, code: 2 });
  assert.equal(readFileSync(extra, 'utf8'), 'extra');
  assert.ok(!existsSync(purgeFile(f)));
});
