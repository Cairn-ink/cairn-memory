import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { captureSettings } from '../lib/local-capture.mjs';
import { readDescriptor, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { fixtureBinaryGuard } from './fixture-clients.mjs';
import { claude, codex, confirm, installer, launch, linux, operator, prepare, providerFixture, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const currentVersion = readJSON(new URL('../package.json', import.meta.url)).version;
const phrase = 'A synthetic zircon observatory opens on Thursday.';
const localSetupDone = /Local memory setup complete/u;
const verified = /Local cutover verified/u;
const active = /Local cutover active/u;

function publishedEntry(f, version) {
  const source = join(f.parent, 'published');
  const git = { cwd: repo, env: { PATH: '/usr/bin:/bin', HOME: f.home } };
  const tag = `installer-v${version}`;
  const tagged = spawnSync('git', ['cat-file', '-e', `${tag}:packages/setup/package.json`], git);
  assert.ifError(tagged.error);
  if (tagged.status !== 0) return installer;
  mkdirSync(source, { mode: 0o700 });
  const archive = execFileSync('git', ['archive', tag, '--', 'packages/setup/bin', 'packages/setup/lib',
    'packages/setup/package.json', 'packages/setup/runtime'], { ...git, maxBuffer: 16 * 1024 * 1024 });
  execFileSync('/usr/bin/tar', ['-xf', '-', '-C', source], { input: archive, env: git.env });
  assert.equal(readJSON(join(source, 'packages/setup/package.json')).version, version);
  return join(source, 'packages/setup/bin/memory.mjs');
}

async function freshHome(t, version, { published = false, capture = true } = {}) {
  const { path: parent } = createTestWorkspace(t, { prefix: 'setup-07x-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin'), tmp = join(parent, 'tmp');
  const root = join(home, '.cairn-memory'), database = join(root, 'data/memory.sqlite');
  const env = { HOME: home, PATH: bin, TMPDIR: tmp, CODEX_HOME: join(home, '.codex'), LANG: 'C.UTF-8',
    CAIRN_SETUP_NPM_OFFLINE: '1' };
  const f = { parent, home, bin, root, database, env };
  for (const path of [home, bin, tmp, join(home, '.claude')]) mkdirSync(path, { mode: 0o700 });
  const state = join(parent, 'claude-state.json');
  writeFileSync(state, '{}');
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
${fixtureBinaryGuard(parent)}
process.env.FAKE_STATE = ${JSON.stringify(state)};
process.env.FAKE_CALLS = ${JSON.stringify(join(parent, 'claude-calls.jsonl'))};
${readFileSync(new URL('./fake-claude.mjs', import.meta.url), 'utf8')}`, { mode: 0o700 });

  // Stage only the legacy npm install from CI's pinned dependencies. The CLI
  // still verifies the shipped archive and installed files, probes the engine,
  // registers the client and initializes the real store with the capture hook.
  // Core candidate installation runs the regular offline npm path.
  const stage = join(parent, 'stage-legacy.mjs');
  writeFileSync(stage, `
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
const [app, archive] = process.argv.slice(2);
const modules = join(app, 'node_modules');
mkdirSync(modules, { recursive: true });
execFileSync('/usr/bin/tar', ['-xzf', archive, '-C', modules], { env: { PATH: '/usr/bin:/bin' } });
renameSync(join(modules, 'package'), join(modules, 'cairn-memory-local-preview'));
for (const [adapter, names] of [['mcp', ['@modelcontextprotocol/core', '@modelcontextprotocol/server', 'zod']],
  ['openai', ['tiktoken']]]) {
  for (const name of names) cpSync(join(${JSON.stringify(repo)}, 'adapters', adapter, 'node_modules', name),
    join(modules, name), { recursive: true });
}
`);
  f.preload = join(parent, 'observe-setup.mjs');
  f.requests = join(parent, 'provider-requests');
  writeFileSync(f.requests, '');
  writeFileSync(f.preload, `
import cp from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawn;
cp.spawn = (program, args, options) => {
  if (program === 'npm' && args.at(-1)?.endsWith('/cairn-memory-local-preview-0.0.0-preview.1.tgz')) {
    return spawn(process.execPath, [${JSON.stringify(stage)}, args[args.indexOf('--prefix') + 1], args.at(-1)], options);
  }
  return spawn(program, args, options);
};
syncBuiltinESMExports();
globalThis.fetch = async () => {
  appendFileSync(${JSON.stringify(f.requests)}, 'fetch\\n');
  throw new Error('unexpected provider request in local setup');
};
`);
  const entry = published ? publishedEntry(f, version) : installer;
  assert.match(operator(f, capture ? setup : [...setup, '--no-capture'], { entry, preload: f.preload }), localSetupDone);
  if (entry === installer && version !== currentVersion) {
    // Checkouts can lack release tags. Keep the real first-run store and
    // model the published version in its v1 record when the tag is unavailable.
    await withLocalLock(root, async () => {
      const descriptor = await readDescriptor(root);
      descriptor.installerVersion = version;
      await writeDescriptor(root, descriptor);
    });
  }
  const descriptor = await readDescriptor(root);
  assert.equal(descriptor.version, 'cairn-local-installation-v1');
  assert.equal(descriptor.state, 'installed');
  assert.equal(descriptor.installerVersion, version);
  assert.equal(descriptor.database.path, database);
  assert.equal(existsSync(join(root, '.legacy-cutover.json')), false);
  return f;
}

function schemaVersion(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('PRAGMA user_version').get().user_version; }
  finally { db.close(); }
}

function clientCall(f, name, args) {
  const { command: node, args: [entry, ...vector] } = claude(f);
  // Exercise the registered MCP vector in-process without leaving a daemon.
  const result = launch(f, entry, vector, { node, env: { NODE_OPTIONS: '--max-old-space-size=4096' },
    preload: f.preload, input: tool(name, args) });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout.trim());
  assert.equal(reply.result.isError ?? false, false, result.stdout);
  const { text } = reply.result.content[0];
  assert.equal(JSON.parse(text).ok, true, text);
  return text;
}

async function assertCutover(t, version, { published = false, keyed = false } = {}) {
  const f = await freshHome(t, version, { published });
  assert.equal(schemaVersion(f.database), 29);
  clientCall(f, 'remember_memory', { content: phrase });
  const legacy = claude(f);
  const env = keyed ? { OPENAI_API_KEY: providerFixture } : {};
  assert.match(operator(f, setup, { preload: f.preload, env }), verified);
  assert.match(operator(f, ['status']), verified);
  assert.deepEqual(claude(f), legacy);
  assert.equal(schemaVersion(f.database), 29);

  const prepared = await readDescriptor(f.root, { allowV2: true });
  assert.equal(prepared.migration.state, 'verified');
  assert.match(operator(f, confirm, { preload: f.preload, env }), active);
  assert.match(operator(f, ['status']), active);
  const installed = claude(f);
  assert.match(installed.args[0], /\/core-local-v1-/u);
  assert.notDeepEqual(installed, legacy);
  assert.equal(schemaVersion(installed.args[2]), 9);
  assert.ok(clientCall(f, 'read_memory_context', { query: 'zircon', types: ['memory'], intent: 'current',
    semantic: false }).includes(phrase));
  if (keyed) {
    const consent = join(f.root, `.cutover-${prepared.migration.cutover.id}`, 'provider-consent.json');
    assert.equal(readJSON(consent).profile, 'openai-baseline-v1');
    assert.equal(readFileSync(f.requests, 'utf8'), '');
  }
}

for (const version of ['0.7.1', '0.7.0']) {
  test(`second setup verifies a fresh published ${version} home until explicit confirmation`, linux,
    t => assertCutover(t, version, { published: true }));
}
test('second setup verifies a fresh home from the running installer until explicit confirmation', linux,
  t => assertCutover(t, currentVersion));
// The preload observes global fetch in the setup and confirm CLI processes.
// Their child processes run without it. The MCP readback uses no synthetic key.
test('keyed setup and confirmation do not call global fetch in the installer processes', linux,
  t => assertCutover(t, '0.7.1', { published: true, keyed: true }));

test('fresh 0.7.x setup with capture off defers until the legacy store exists', linux, async t => {
  const f = await freshHome(t, '0.7.0', { published: true, capture: false });
  const original = await readDescriptor(f.root);
  assert.equal(existsSync(f.database), false);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.match(operator(f, setup, { preload: f.preload }), localSetupDone);
    assert.equal((await readDescriptor(f.root)).version, original.version);
    assert.equal((await captureSettings(f.root)).clients.claude.enabled, false);
    assert.equal(existsSync(f.database), false);
  }
  assert.deepEqual(readJSON(join(f.root, '.legacy-cutover.json')), {
    installerVersion: original.installerVersion, createdAt: original.createdAt,
    ownerId: original.ownerId, databasePath: f.database,
  });
  clientCall(f, 'remember_memory', { content: phrase });
  assert.equal(schemaVersion(f.database), 29);
  assert.match(operator(f, setup, { preload: f.preload }), verified);
});

test('two runs with excluded 0.6.10 provenance repair on legacy and a current-version run only verifies', linux, async t => {
  const f = await freshHome(t, '0.6.10');
  assert.equal(schemaVersion(f.database), 29);
  const legacy = claude(f);
  for (let attempt = 0; attempt < 2; attempt++) {
    const descriptor = await readDescriptor(f.root);
    descriptor.installerVersion = '0.6.10';
    await withLocalLock(f.root, () => writeDescriptor(f.root, descriptor));
    assert.match(operator(f, setup, { preload: f.preload }), localSetupDone);
    const repaired = await readDescriptor(f.root);
    assert.equal(repaired.version, 'cairn-local-installation-v1');
    assert.equal(repaired.installerVersion, currentVersion);
    assert.deepEqual(claude(f), legacy);
  }
  assert.match(operator(f, setup, { preload: f.preload }), verified);
  assert.deepEqual(claude(f), legacy);
  assert.equal(schemaVersion(f.database), 29);
});

for (const [version, moved] of [['0.7.1', true], ['0.6.12', true], ['0.7.1', false]]) {
  const scenario = moved ? 'moved Node' : 'a client vector pointing to a different Node';
  test(`plain setup repairs ${scenario} on published ${version} before the next run verifies`, linux, async t => {
    const f = await freshHome(t, version, { published: true });
    const previousNode = join(f.bin, 'moved-node');
    symlinkSync(process.execPath, previousNode);
    const before = await readDescriptor(f.root);
    if (moved) before.node = previousNode;
    before.clients.claude.vector.node = previousNode;
    await withLocalLock(f.root, () => writeDescriptor(f.root, before));
    const settings = join(f.home, '.claude.json');
    const native = readJSON(settings);
    native.mcpServers['cairn-local'].command = previousNode;
    writeFileSync(settings, JSON.stringify(native));
    if (moved) unlinkSync(previousNode);

    assert.match(operator(f, ['status']), moved ? /Node: missing/u : /Node: available/u);
    assert.match(operator(f, setup, { preload: f.preload }), localSetupDone);
    const repaired = await readDescriptor(f.root);
    assert.equal(repaired.version, before.version);
    assert.equal(repaired.ownerId, before.ownerId);
    assert.equal(repaired.node, process.execPath);
    assert.equal(repaired.clients.claude.vector.node, process.execPath);
    const registration = claude(f);
    assert.equal(registration.command, process.execPath);
    assert.equal(registration.args[2], f.database);
    assert.equal(schemaVersion(f.database), 29);

    assert.match(operator(f, setup, { preload: f.preload }), verified);
    assert.match(operator(f, ['status']), verified);
    assert.deepEqual(claude(f), registration);
    assert.equal(schemaVersion(f.database), 29);
  });
}

test('client option adds Codex on a published 0.7.1 legacy store', linux, async t => {
  const f = await freshHome(t, '0.7.1', { published: true });
  const before = await readDescriptor(f.root);
  assert.equal(before.clients.codex, null);
  mkdirSync(f.env.CODEX_HOME, { mode: 0o700 });
  const state = join(f.parent, 'codex-state.json');
  writeFileSync(state, '{}');
  writeFileSync(join(f.bin, 'codex'), `#!${process.execPath}
${fixtureBinaryGuard(f.parent)}
process.env.FAKE_STATE = ${JSON.stringify(state)};
process.env.FAKE_CALLS = ${JSON.stringify(join(f.parent, 'codex-calls.jsonl'))};
${readFileSync(new URL('./fake-codex.mjs', import.meta.url), 'utf8')}`, { mode: 0o700 });

  const legacy = claude(f);
  const added = operator(f, [...setup, '--client', 'codex'], { preload: f.preload });
  assert.match(added, /Codex connected to local memory/u);
  assert.match(added, /Codex format qualification: pending/u);
  const repaired = await readDescriptor(f.root);
  assert.equal(repaired.version, before.version);
  assert.equal(repaired.clients.codex.vector.databasePath, f.database);
  const registration = await codex({ ...f, inspection: { fallbackParent: f.parent, managedPaths: [] } });
  assert.equal(registration.args[2], f.database);
  assert.deepEqual(claude(f), legacy);
  assert.equal(schemaVersion(f.database), 29);
  assert.match(operator(f, setup, { preload: f.preload }), verified);
});

function fakeCodex(f) {
  mkdirSync(f.env.CODEX_HOME, { mode: 0o700 });
  const state = join(f.parent, 'codex-state.json');
  writeFileSync(state, '{}');
  writeFileSync(join(f.bin, 'codex'), `#!${process.execPath}
${fixtureBinaryGuard(f.parent)}
process.env.FAKE_STATE = ${JSON.stringify(state)};
process.env.FAKE_CALLS = ${JSON.stringify(join(f.parent, 'codex-calls.jsonl'))};
${readFileSync(new URL('./fake-codex.mjs', import.meta.url), 'utf8')}`, { mode: 0o700 });
}

for (const [failure, injection] of [
  ['child', `
const launch = cp.spawn;
cp.spawn = (program, args, options) => {
  if (args[0] === '--input-type=module' && args[1] === '-e' &&
      args[2]?.includes('let needsRepair = false;')) {
    appendFileSync(fault, 'child');
    args = [...args.slice(0, 2), 'console.log(JSON.stringify({status:"unchanged"})); process.exitCode = 1;'];
  }
  return launch(program, args, options);
};
`],
  ['reader', `
import fs from 'node:fs/promises';
const readdir = fs.readdir;
fs.readdir = async (path, ...args) => {
  if (path === cache) {
    appendFileSync(fault, 'reader');
    throw Object.assign(new Error('fixture read failure'), { code: 'EIO' });
  }
  return readdir(path, ...args);
};
`],
]) {
  test(`failed read-only Codex ${failure} takes the legacy route`, linux, async t => {
    const f = await freshHome(t, currentVersion);
    fakeCodex(f);
    assert.match(operator(f, [...setup, '--client', 'codex'], { preload: f.preload }), /Codex connected to local memory/u);
    assert.equal((await captureSettings(f.root)).clients.codex.enabled, true);
    const legacy = claude(f);
    const trace = join(f.parent, 'codex-check-fault');
    const preload = join(f.parent, 'fail-codex-check.mjs');
    writeFileSync(preload, readFileSync(f.preload, 'utf8') + `
const fault = ${JSON.stringify(trace)};
const cache = ${JSON.stringify(join(f.root, 'capture-support/codex/qualification'))};
${injection}
syncBuiltinESMExports();
`);
    const result = launch(f, installer, [...setup, '--lang', 'en'], { preload });
    assert.equal(readFileSync(trace, 'utf8'), failure);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Next: reopen Claude Code and Codex/u);
    assert.equal((await readDescriptor(f.root)).version, 'cairn-local-installation-v1');
    assert.deepEqual(claude(f), legacy);
    assert.equal(schemaVersion(f.database), 29);
    assert.match(operator(f, setup, { preload: f.preload }), verified);
  });
}

test('no-capture option disables capture on a published 0.7.1 legacy store', linux, async t => {
  const f = await freshHome(t, '0.7.1', { published: true });
  assert.equal((await captureSettings(f.root)).clients.claude.enabled, true);
  const legacy = claude(f);
  assert.match(operator(f, [...setup, '--no-capture'], { preload: f.preload }), localSetupDone);
  assert.equal((await captureSettings(f.root)).clients.claude.enabled, false);
  assert.match(operator(f, ['status']), /Claude Code local capture: off/u);
  assert.equal((await readDescriptor(f.root)).version, 'cairn-local-installation-v1');
  // A newer installer installs its own legacy engine generation beside the published one.
  const after = claude(f);
  assert.deepEqual({ ...after, args: after.args.slice(1) }, { ...legacy, args: legacy.args.slice(1) });
  assert.match(after.args[0], /\/engine\/[^/]+\/app\/node_modules\/cairn-memory-local-preview\/bin\/cairn-memory\.mjs$/u);
  assert.equal(schemaVersion(f.database), 29);
  assert.match(operator(f, setup, { preload: f.preload }), verified);
});

function inventory(path) {
  return readdirSync(path).sort().map(name => {
    const entry = join(path, name), info = lstatSync(entry);
    return [name, info.mode, info.isDirectory() ? inventory(entry) : readFileSync(entry)];
  });
}

test('unsafe data on a published 0.7.1 home is explained and leaves the legacy installation intact', linux, async t => {
  const f = await freshHome(t, '0.7.1', { published: true });
  const legacy = claude(f), data = join(f.root, 'data');
  chmodSync(data, 0o755);
  try {
    const before = inventory(f.root);
    for (const [language, reason] of [['en', /directory is unsafe/u], ['zh', /本機記憶目錄不安全/u]]) {
      const result = launch(f, installer, [...setup, '--lang', language], { preload: f.preload });
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stdout, reason);
      assert.deepEqual(inventory(f.root), before);
      assert.deepEqual(claude(f), legacy);
    }
  } finally { chmodSync(data, 0o700); }
  assert.equal(schemaVersion(f.database), 29);
  clientCall(f, 'remember_memory', { content: phrase });
});

const languages = ['en', 'zh'];
const abort = ['local-cutover', '--abort'];
const abortHint = [/local-cutover --abort to return to legacy setup/u, /local-cutover --abort 回到舊版安裝流程/u];
const plain = output => output.replace(/\s+/gu, ' ');

function localizedRefusal(f, args, lang, env) {
  const result = launch(f, installer, [...args, '--lang', lang], { preload: f.preload, env });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  return plain(result.stdout);
}

test('changed cutover candidate gives a working abort and restart command in en and zh', linux, async t => {
  const f = await freshHome(t, currentVersion);
  const legacy = claude(f);
  assert.match(operator(f, setup, { preload: f.preload }), verified);
  const descriptor = await readDescriptor(f.root, { allowV2: true });
  descriptor.migration.targetEngineId = descriptor.migration.targetEngineId.replace(/[a-f0-9]$/u, digit => digit === '0' ? '1' : '0');
  await withLocalLock(f.root, () => writeDescriptor(f.root, descriptor));
  const outputs = languages.map(lang => localizedRefusal(f, prepare, lang));
  assert.match(outputs[0], /local-cutover --abort, then setup --local/u);
  assert.match(outputs[1], /local-cutover --abort，再執行 setup --local/u);
  assert.match(operator(f, abort), /Local cutover aborted/u);
  assert.equal((await readDescriptor(f.root)).version, 'cairn-local-installation-v1');
  assert.deepEqual(claude(f), legacy);
  assert.equal(schemaVersion(f.database), 29);
  assert.match(operator(f, setup, { preload: f.preload }), verified);
});

test('cutover with a missing installation root does not blame an option in en and zh', linux, async t => {
  const { path: home } = createTestWorkspace(t, { prefix: 'setup-07x-arguments-' });
  const f = { parent: home, env: { HOME: home, PATH: home, TMPDIR: home } };
  const outputs = languages.map(lang => localizedRefusal(f, prepare, lang));
  assert.match(outputs[0], /An unexpected error interrupted preparation/u);
  assert.match(outputs[1], /準備切換時發生未預期的錯誤/u);
});

for (const [index, lang] of languages.entries()) {
  test(`late and resumed paused-recovery refusals name abort in ${lang}`, linux, async t => {
    const f = await freshHome(t, currentVersion);
    const legacy = claude(f);
    const db = new DatabaseSync(f.database, { readOnly: true });
    let late;
    try {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 29);
      late = localizedRefusal(f, setup, lang);
    } finally { db.close(); }
    assert.equal((await readDescriptor(f.root, { allowV2: true })).migration.state, 'paused-recovery');
    chmodSync(f.database, 0o644);
    let resumed;
    try { resumed = localizedRefusal(f, setup, lang); }
    finally { chmodSync(f.database, 0o600); }
    assert.deepEqual([late, resumed].map(output => abortHint[index].test(output)), [true, true],
      `Late refusal: ${late}\nResumed refusal: ${resumed}`);
    const retried = launch(f, installer, [...setup, '--lang', lang], { preload: f.preload });
    assert.equal(retried.status, 0, retried.stdout + retried.stderr);
    assert.match(plain(retried.stdout), abortHint[index]);
    assert.equal((await readDescriptor(f.root, { allowV2: true })).migration.state, 'verified');
    assert.match(operator(f, abort), /Local cutover aborted/u);
    assert.equal((await readDescriptor(f.root)).version, 'cairn-local-installation-v1');
    assert.deepEqual(claude(f), legacy);
    assert.equal(schemaVersion(f.database), 29);
  });
}
