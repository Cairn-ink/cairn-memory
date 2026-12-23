import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import setupPackage from '../package.json' with { type: 'json' };
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { fixtureBinaryGuard } from './fixture-clients.mjs';
import { readDescriptor, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { engineIdFor } from '../lib/local-engine.mjs';
import { translator } from '../lib/messages.mjs';
import { confirm, installer, launch, legacyFixture, linux, operator, setup } from './local-cutover-fix-support.mjs';

const en = translator('en'), zh = translator('zh');
const paused = 'Local cutover paused. Close local Cairn sessions, then retry.';
const legacyEntry = fileURLToPath(new URL('./legacy-setup.mjs', import.meta.url));
const setupAgain = 'npx @cairn-ink/memory setup --local';
const lines = output => output.trimEnd().split('\n');

// An install from before 0.6.11 gets a plain setup, which installs the bundled engine. Stage it, with the
// pinned adapter dependencies, so the test runs without a registry cache (as local-cutover-missing-db does).
async function stageEngine(root) {
  const runtime = new URL('../runtime/engine/', import.meta.url);
  const manifestBytes = await readFile(new URL('manifest.json', runtime));
  const { package: engine } = JSON.parse(manifestBytes);
  const modules = join(root, 'engine', engineIdFor(setupPackage.version, manifestBytes), 'app', 'node_modules');
  await mkdir(modules, { recursive: true, mode: 0o700 });
  const archive = fileURLToPath(new URL(`${engine.name}-${engine.version}.tgz`, runtime));
  execFileSync('tar', ['-xzf', archive, '-C', modules], { env: { PATH: '/usr/bin:/bin' } });
  await rename(join(modules, 'package'), join(modules, engine.name));
  const adapters = new URL('../../../adapters/', import.meta.url);
  for (const [adapter, names] of [['mcp', ['@modelcontextprotocol/core', '@modelcontextprotocol/server', 'zod']],
    ['openai', ['tiktoken']]]) {
    for (const name of names) await cp(new URL(`${adapter}/node_modules/${name}`, adapters), join(modules, name), { recursive: true });
  }
}

async function installedBy(fixture, version) {
  await withLocalLock(fixture.root, async () => {
    const descriptor = await readDescriptor(fixture.root);
    descriptor.installerVersion = version;
    await writeDescriptor(fixture.root, descriptor);
  });
  await stageEngine(fixture.root);
}

// A new home with a stub Claude Code. The legacy engine's npm install is staged from CI's pinned dependencies
// (as local-cutover-07x-fresh does), so the run needs no registry cache; the CLI still verifies the shipped
// archive, registers the client and initializes the store. Any provider request fails the run.
function freshHome(t) {
  const { path: parent } = createTestWorkspace(t, { prefix: 'setup-next-step-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin'), tmp = join(parent, 'tmp');
  const env = { HOME: home, PATH: bin, TMPDIR: tmp, CODEX_HOME: join(home, '.codex'), LANG: 'C.UTF-8', CAIRN_SETUP_NPM_OFFLINE: '1' };
  if (process.env.CAIRN_SETUP_NPM_CACHE) env.CAIRN_SETUP_NPM_CACHE = process.env.CAIRN_SETUP_NPM_CACHE;
  const f = { parent, home, bin, root: join(home, '.cairn-memory'), env };
  for (const path of [home, bin, tmp, join(home, '.claude')]) mkdirSync(path, { mode: 0o700 });
  const state = join(parent, 'claude-state.json');
  writeFileSync(state, '{}');
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
${fixtureBinaryGuard(parent)}
process.env.FAKE_STATE = ${JSON.stringify(state)};
process.env.FAKE_CALLS = ${JSON.stringify(join(parent, 'claude-calls.jsonl'))};
${readFileSync(new URL('./fake-claude.mjs', import.meta.url), 'utf8')}`, { mode: 0o700 });
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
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
  f.preload = join(parent, 'stage-setup.mjs');
  writeFileSync(f.preload, `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawn;
cp.spawn = (program, args, options) => {
  if (program === 'npm' && args.at(-1)?.endsWith('/cairn-memory-local-preview-0.0.0-preview.1.tgz')) {
    return spawn(process.execPath, [${JSON.stringify(stage)}, args[args.indexOf('--prefix') + 1], args.at(-1)], options);
  }
  return spawn(program, args, options);
};
syncBuiltinESMExports();
globalThis.fetch = async () => { throw new Error('unexpected provider request in local setup'); };
`);
  return f;
}

test('the new lines are plain text in both languages', () => {
  for (const t of [en, zh]) {
    for (const key of ['local_cutover_not_prepared', 'local_next_finish_upgrade']) {
      const line = t(key);
      assert.notEqual(line, key);
      assert.doesNotMatch(line, /[{}\n]/u, line);
    }
  }
  assert.match(en('local_cutover_not_prepared'), /setup --local.*local-cutover --confirm/u);
  assert.match(zh('local_cutover_not_prepared'), /setup --local.*local-cutover --confirm/u);
  // The next run can still refuse the upgrade, so the hint names the run without promising the result.
  for (const t of [en, zh]) assert.match(t('local_next_finish_upgrade'), /setup --local/u);
  assert.doesNotMatch(en('local_next_finish_upgrade'), /finish|complete/iu);
  assert.doesNotMatch(zh('local_next_finish_upgrade'), /完成/u);
});

test('confirm with no prepared upgrade says to run setup --local instead of the pause line', linux, async t => {
  const fixture = await legacyFixture(t);
  const before = JSON.stringify(await readDescriptor(fixture.root));

  const output = operator(fixture, confirm, { code: 2 });
  assert.deepEqual(lines(output).slice(-1), [en('local_cutover_not_prepared')], output);
  assert.ok(!output.includes(paused), output);

  const chinese = launch(fixture, installer, [...confirm, '--lang', 'zh']);
  assert.equal(chinese.status, 2, chinese.stdout + chinese.stderr);
  assert.deepEqual(lines(chinese.stdout).slice(-1), [zh('local_cutover_not_prepared')], chinese.stdout);
  assert.equal(JSON.stringify(await readDescriptor(fixture.root)), before);
});

test('confirm after a legacy --no-capture setup, before any store exists, says nothing is prepared', linux, async t => {
  const f = freshHome(t);
  operator(f, [...setup, '--no-capture'], { entry: legacyEntry, preload: f.preload });
  const output = operator(f, confirm, { code: 2, preload: f.preload });
  assert.deepEqual(lines(output).slice(-1), [en('local_cutover_not_prepared')], output);
  assert.ok(!output.includes(paused), output);
});

test('a 0.6.6 install: setup --local says to run it again, and the second run prepares the upgrade', linux, async t => {
  const fixture = await legacyFixture(t);
  await installedBy(fixture, '0.6.6');

  const first = operator(fixture, setup);
  const tail = lines(first).slice(-2);
  assert.deepEqual(tail, [en('local_next_finish_upgrade'), setupAgain], first);
  assert.ok(!first.includes('Next: reopen'), first);
  assert.ok(first.includes(en('local_done')), first);
  const installed = await readDescriptor(fixture.root);
  assert.equal(installed.migration, undefined);
  assert.notEqual(installed.installerVersion, '0.6.6');

  assert.deepEqual(lines(operator(fixture, confirm, { code: 2 })).slice(-1), [en('local_cutover_not_prepared')]);

  const second = operator(fixture, setup);
  assert.match(second, /Local cutover verified/u);
  assert.ok(!second.includes(en('local_next_finish_upgrade')), second);
  assert.equal((await readDescriptor(fixture.root, { allowV2: true })).migration.state, 'verified');
});

test('a 0.6.11 install prepares the upgrade on the first run, with no setup-again line', linux, async t => {
  const fixture = await legacyFixture(t);
  const output = operator(fixture, setup);
  assert.match(output, /Local cutover verified/u);
  assert.ok(!output.includes(en('local_next_finish_upgrade')), output);
});

test('a 0.6.6 install set up with --client keeps the Chinese setup-again line', linux, async t => {
  const fixture = await legacyFixture(t);
  await installedBy(fixture, '0.6.6');
  const result = launch(fixture, installer, [...setup, '--client', 'claude', '--lang', 'zh']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result.stdout).slice(-2), [zh('local_next_finish_upgrade'), setupAgain], result.stdout);
});

test('a legacy setup --local says to run it again, and the second run prepares the upgrade', linux, async t => {
  const f = freshHome(t);
  const first = operator(f, setup, { entry: legacyEntry, preload: f.preload });
  assert.ok(first.includes(en('local_done')), first);
  assert.deepEqual(lines(first).slice(-2), [en('local_next_finish_upgrade'), setupAgain], first);
  assert.ok(!first.includes('Next: reopen'), first);
  assert.equal((await readDescriptor(f.root)).migration, undefined);

  const second = operator(f, setup, { preload: f.preload });
  assert.match(second, /Local cutover verified/u);
  assert.ok(!second.includes(en('local_next_finish_upgrade')), second);
});

test('a fresh setup prints the setup-again line only when the next setup --local prepares the upgrade', linux, async t => {
  const f = freshHome(t);
  const first = operator(f, [...setup, '--no-capture'], { preload: f.preload });
  const hinted = lines(first).at(-1) === setupAgain;
  const second = operator(f, setup, { preload: f.preload });
  assert.equal(/Local cutover verified/u.test(second), hinted, first + '\n---\n' + second);
});
