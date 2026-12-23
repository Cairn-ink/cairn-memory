import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { binaryIdentity, qualifyBinary } from '../../../integrations/codex/qualification.mjs';
import { attemptName } from '../../../packaging/core-local/capture-codex-qualification.mjs';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { activeCodexQualification } from '../lib/local-capture.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';
import { installer, linux, operator, readJSON, setup } from './local-cutover-fix-support.mjs';

const formats = fileURLToPath(new URL('../../../integrations/codex/test/fixtures/', import.meta.url));
const evidence = readJSON(join(formats, 'binary-0.167.2/format.json'));

function fixture(t) {
  const cache = process.env.CAIRN_SETUP_NPM_CACHE;
  if (!engineCacheComplete(cache)) return skipMissingEngineCache(t, 'A local install requires the offline engine cache.');
  const { path: parent } = createTestWorkspace(t, { prefix: 'codex-status-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin');
  for (const path of [home, bin]) mkdirSync(path, { mode: 0o700 });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), TMPDIR: parent, PATH: bin, LANG: 'C.UTF-8',
    CAIRN_SETUP_NPM_CACHE: cache, CAIRN_SETUP_NPM_OFFLINE: '1' };
  // A changed format lacks something that is read.
  const codex = (path, changedFormat = false) => {
    const state = join(parent, changedFormat ? 'changed-codex.json' : 'codex.json');
    writeFileSync(state, JSON.stringify({ version: '0.167.2', formatEvidence: formats, changedFormat }));
    writeFileSync(path, '#!' + process.execPath + '\n' + fixtureBinaryGuard(parent) +
      'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
      readFileSync(new URL('./fake-codex.mjs', import.meta.url), 'utf8') + '\n/*\n' +
      Object.values(evidence.hooks).map(value => JSON.stringify(value, null, 2)).join('\n') +
      '\n' + SERDE_MARKERS.join('\n') + '\n*/\n', { mode: 0o700 });
  };
  codex(join(bin, 'codex'));
  assertFixtureClients(env, parent);
  return { home, parent, bin, env, codex, root: join(home, '.cairn-memory'), inspection: { fallbackParent: parent, managedPaths: [] } };
}

test('status on the current engine says that saving goes on while the running Codex is unchecked, and that it stops when Codex changed', { ...linux, timeout: 300000 }, async t => {
  const f = fixture(t);
  if (!f) return;
  // One command installs two engines. Allow for a busy machine.
  const installed = spawnSync(process.execPath, [installer, ...setup, '--lang', 'en'],
    { env: f.env, cwd: f.parent, encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL' });
  assert.ifError(installed.error);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const status = () => operator(f, ['status']).replace(/\s+/gu, ' ');
  const active = 'Local cutover active.', unchecked = 'This Codex version has not been checked yet. Conversations are saved as usual.';
  const saves = () => {
    const text = status();
    assert.ok(text.includes('Codex local capture: on (on).') && text.includes(unchecked), text);
    assert.doesNotMatch(text, /blocked|qualification|Saving is paused/u);
  };
  const quiet = () => {
    const text = status();
    assert.ok(text.includes(active), text);
    assert.doesNotMatch(text, /qualification|Codex local capture|has not been checked/u);
  };
  quiet();

  // Codex replaced its program and a hook met the new one.
  const config = join(f.root, 'capture-support/codex/installation.json'), cache = join(dirname(config), 'qualification');
  const binaryPath = join(f.parent, 'updated-codex');
  writeFileSync(binaryPath, 'updated', { mode: 0o700 });
  const host = { binaryPath, kind: 'app-server', identity: await binaryIdentity(binaryPath) };
  const write = (name, value) => writeFileSync(join(cache, name), JSON.stringify(value), { mode: 0o600 });
  write('observed-app-server.json', host);
  saves();
  const attempt = { identity: host.identity, status: 'failed', reason: 'format_changed', at: Date.now(), retryAfter: Date.now() + 300000 };
  write(attemptName(host.identity), attempt);
  saves();

  // Saving that was turned off is reported as off, not as going on.
  operator(f, ['config', '--local-capture', 'off', '--client', 'codex']);
  assert.ok(status().includes('Codex local capture: off (off).'), status());
  assert.ok(!status().includes(unchecked), status());
  writeFileSync(join(f.root, 'capture-settings.json'),
    JSON.stringify({ ...readJSON(join(f.root, 'capture-settings.json')), clients: {} }), { mode: 0o600 });
  const generation = readdirSync(join(f.root, 'capture/codex')).find(name => name.startsWith('core-'));
  const path = join(f.root, 'capture/codex', generation, 'binding.json'), binding = readJSON(path);
  writeFileSync(path, JSON.stringify({ ...binding, phase: 'armed' }), { mode: 0o600 });
  saves();

  // An engine without this report keeps its earlier status.
  const report = join(dirname(binding.executable), 'capture-codex-check.mjs');
  renameSync(report, report + '.away');
  quiet();
  renameSync(report + '.away', report);

  assert.equal((await qualifyBinary(config, host, { collect: async () => ({ evidence, version: '0.167.2',
    binarySha256: '0'.repeat(64) }) })).status, 'qualified');
  quiet();

  // Setup meets a server with a changed format after the clock moved back.
  const server = join(f.env.CODEX_HOME, 'packages/app-server-daemon/current/bin/codex'), ahead = new Date(Date.now() + 3600000);
  mkdirSync(dirname(server), { recursive: true, mode: 0o700 });
  f.codex(server, true);
  utimesSync(join(cache, 'observed-cli.json'), ahead, ahead);
  assert.equal((await activeCodexQualification(process.execPath, config, { env: f.env })).status, 'changed');
  assert.ok(status().includes('Codex local capture: blocked (qualification_required).'), status());
  assert.match(status(), /Codex changed its format\. Saving is paused until Cairn is updated\./u);
});
