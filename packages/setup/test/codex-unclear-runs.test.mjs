import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordUnclearRun } from '../../../integrations/codex/unclear-runs.mjs';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { hookCommand, installedStatus } from '../lib/codex-runtime.mjs';
import { messages, translator } from '../lib/messages.mjs';
import { policyPath } from '../runtime/integrations/client/automatic-policy.mjs';
import { privateWrite } from '../runtime/integrations/client/private-state.mjs';
import { writeCredential } from '../runtime/integrations/codex/installed-state.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';
import { installer, linux, operator, readJSON, setup } from './local-cutover-fix-support.mjs';

test('cloud status says how many Codex conversations stayed unsaved because nobody could tell who started Codex', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('status must remain local'));
  const { path } = createTestWorkspace(t, { prefix: 'codex-unclear-status-' });
  const home = join(path, 'home'), directory = join(home, 'cairn'), root = join(path, 'root');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(root, { mode: 0o700 });
  const installation = join(directory, 'installation.json');
  const config = { version: 1, enabled: true, hostVersion: '0.166.0', codex: join(path, 'codex'), node: process.execPath,
    home, root, pairingRecord: null, usesClaude: false, endpoint: 'https://example.invalid', runtime: path, dailyCap: 200, captureExec: false };
  await privateWrite(installation, JSON.stringify(config));
  await writeCredential(installation, config.endpoint, 'synthetic');
  // On a Mac, a program without this part is from before automatic memory for Codex.
  await mkdir(join(path, 'integrations/codex'), { recursive: true });
  await writeFile(join(path, 'integrations/codex/running-host-darwin.mjs'), '');
  await privateWrite(policyPath(root, config.endpoint), JSON.stringify({ version: 1, dailyCap: 200, concurrency: 2 }));
  const hooks = Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact'].map(event =>
    [event, [{ hooks: [{ command: hookCommand(config, installation, event) }] }]]));
  const status = async language => {
    const lines = [];
    await installedStatus({ home, hostVersion: '0.166.0', hostVerdict: { status: 'qualified' }, cliHost: { identity: 'a'.repeat(64), kind: 'cli' },
      write: line => lines.push(line), t: translator(language), snapshot: async () => ({ text: JSON.stringify({ hooks }) }) });
    return lines;
  };
  const line = (language, count) => '  ' + translator(language)('codex_unclear_runs', { count });
  for (const language of ['en', 'zh']) assert.ok(!(await status(language)).some(text => text === line(language, 0)));
  for (const session of ['one', 'two', 'one']) await recordUnclearRun(directory, session);
  for (const language of ['en', 'zh']) {
    assert.equal(typeof messages.codex_unclear_runs[language], 'string');
    assert.ok((await status(language)).includes(line(language, 2)));
  }
});

test('local status says so too, for the engine in use', { ...linux, timeout: 300000 }, async t => {
  const cache = process.env.CAIRN_SETUP_NPM_CACHE;
  if (!engineCacheComplete(cache)) return skipMissingEngineCache(t, 'A local install requires the offline engine cache.');
  const { path: parent } = createTestWorkspace(t, { prefix: 'codex-unclear-local-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin'), state = join(parent, 'codex.json');
  for (const path of [home, bin]) mkdirSync(path, { mode: 0o700 });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), TMPDIR: parent, PATH: bin, LANG: 'C.UTF-8',
    CAIRN_SETUP_NPM_CACHE: cache, CAIRN_SETUP_NPM_OFFLINE: '1' };
  const formats = fileURLToPath(new URL('../../../integrations/codex/test/fixtures/', import.meta.url));
  writeFileSync(state, JSON.stringify({ version: '0.167.2', formatEvidence: formats }));
  writeFileSync(join(bin, 'codex'), '#!' + process.execPath + '\n' + fixtureBinaryGuard(parent) +
    'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
    readFileSync(new URL('./fake-codex.mjs', import.meta.url), 'utf8') + '\n/*\n' +
    Object.values(readJSON(join(formats, 'binary-0.167.2/format.json')).hooks).map(value => JSON.stringify(value, null, 2)).join('\n') +
    '\n' + SERDE_MARKERS.join('\n') + '\n*/\n', { mode: 0o700 });
  assertFixtureClients(env, parent);
  const f = { home, parent, env, inspection: { fallbackParent: parent, managedPaths: [] } };
  const installed = spawnSync(process.execPath, [installer, ...setup, '--lang', 'en'],
    { env, cwd: parent, encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL' });
  assert.ifError(installed.error);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const status = options => operator(f, ['status'], options).replace(/\s+/gu, ' ');
  const before = status();
  assert.ok(before.includes('Local cutover active.'), before);
  assert.doesNotMatch(before, /Codex conversations not saved/u);
  // Both local engines count in this folder, so an upgrade keeps the number.
  await recordUnclearRun(join(home, '.cairn-memory/capture/codex'), 'synthetic-session');
  const after = status();
  assert.ok(after.includes(translator('en')('codex_unclear_runs', { count: 1 })), after);
  // The same screens on a Mac. An update has left two open Codex programs behind.
  const preload = join(parent, 'mac.mjs'), earlier = translator('en')('local_capture_codex_macos').replace(/\s+/gu, ' ');
  writeFileSync(preload, `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      const module = next(url, context), from = 'platform = process.platform';
      if (url.endsWith('/runtime/integrations/codex/running-host-darwin.mjs')) return { ...module,
        source: 'export * from ' + JSON.stringify(url + '?original') + '; export const detectDarwinHost = async () => undefined, countReplaced = async () => 2;' };
      if (!url.endsWith('/lib/setup.mjs')) return module;
      if (!module.source.toString().includes(from)) throw new Error('setup no longer takes a platform');
      return { ...module, source: module.source.toString().replaceAll(from, "platform = 'darwin'") };
    } });`);
  const supported = status({ preload }), replaced = translator('en')('codex_replaced', { count: 2 });
  assert.ok(supported.includes(replaced) && !supported.includes(earlier), supported);
  // An engine from before macOS was supported saves nothing from Codex there, however new the program is.
  const engines = join(home, '.cairn-memory/engine'), inside = 'app/node_modules/cairn-memory-core-local-candidate/integrations/codex/running-host-darwin.mjs';
  for (const engine of readdirSync(engines)) rmSync(join(engines, engine, inside), { force: true });
  const unsupported = status({ preload }), linuxScreen = status();
  assert.ok(unsupported.includes(earlier) && !unsupported.includes(replaced), unsupported);
  assert.ok(!linuxScreen.includes(earlier) && !linuxScreen.includes(replaced), linuxScreen);
});
