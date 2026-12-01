import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { captureSettings } from '../lib/local-capture.mjs';
import { readDescriptor, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { fixtureBinaryGuard } from './fixture-clients.mjs';
import { claude, confirm, installer, launch, linux, operator, providerFixture, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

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
  if (tagged.status !== 0) {
    assert.equal(execFileSync('git', ['rev-parse', '--is-shallow-repository'], git).toString().trim(), 'true');
    return installer;
  }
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
  const f = { parent, home, root, database, env };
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
    // Shallow release CI may not have the tags. Both releases use the same
    // legacy bundle, so keep the real first-run store and pin the v1 provenance.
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
test('keyed setup and confirmation make zero provider requests', linux,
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

test('an excluded installer version stays on the legacy setup path', linux, async t => {
  const f = await freshHome(t, '0.6.10');
  assert.equal(schemaVersion(f.database), 29);
  const legacy = claude(f);
  assert.match(operator(f, setup, { preload: f.preload }), localSetupDone);
  assert.equal((await readDescriptor(f.root)).version, 'cairn-local-installation-v1');
  assert.deepEqual(claude(f), legacy);
  assert.equal(schemaVersion(f.database), 29);
});
