import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { binaryIdentity } from '../../../integrations/codex/qualification.mjs';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';
import { attemptName } from '../../../packaging/core-local/capture-codex-qualification.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { codexCaptureNeedsQualification, showCapture } from '../lib/local-capture.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';
import { installer, linux, operator, readJSON, setup } from './local-cutover-fix-support.mjs';

const formats = fileURLToPath(new URL('../../../integrations/codex/test/fixtures/', import.meta.url));
const evidence = readJSON(join(formats, 'binary-0.167.2/format.json'));

function fixture(t, formatEvidence = formats) {
  const cache = process.env.CAIRN_SETUP_NPM_CACHE;
  if (!engineCacheComplete(cache)) return skipMissingEngineCache(t, 'A local install requires the offline engine cache.');
  const { path: parent } = createTestWorkspace(t, { prefix: 'codex-status-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin'), state = join(parent, 'codex.json');
  for (const path of [home, bin]) mkdirSync(path, { mode: 0o700 });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), TMPDIR: parent, PATH: bin, LANG: 'C.UTF-8',
    CAIRN_SETUP_NPM_CACHE: cache, CAIRN_SETUP_NPM_OFFLINE: '1' };
  writeFileSync(state, JSON.stringify({ version: '0.167.2', formatEvidence }));
  const codex = (path, markers) => writeFileSync(path, '#!' + process.execPath + '\n' + fixtureBinaryGuard(parent) +
    'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
    readFileSync(new URL('./fake-codex.mjs', import.meta.url), 'utf8') + '\n/*\n' +
    Object.values(evidence.hooks).map(value => JSON.stringify(value, null, 2)).join('\n') +
    '\n' + markers.join('\n') + '\n*/\n', { mode: 0o700 });
  codex(join(bin, 'codex'), SERDE_MARKERS);
  assertFixtureClients(env, parent);
  return { home, parent, bin, env, codex, root: join(home, '.cairn-memory'), inspection: { fallbackParent: parent, managedPaths: [] } };
}

test('a Codex that was not checked yet is mentioned only while saving is on', () => {
  for (const [outcome, said] of [[{ status: 'active' }, true], [{ status: 'blocked', reason: 'recovery_required' }, false], [{ status: 'prepared' }, false]]) {
    const lines = [];
    showCapture('codex', { ...outcome, qualification: { status: 'unchecked', reason: 'qualification_pending' } },
      { write: line => lines.push(line), t: key => key, requireActiveCapture: false, platform: 'linux' });
    assert.equal(lines.includes('local_capture_codex_unchecked'), said, outcome.status);
  }
});

function install(f) {
  const installed = spawnSync(process.execPath, [installer, ...setup, '--lang', 'en'],
    { env: f.env, cwd: f.parent, encoding: 'utf8', timeout: 300000, killSignal: 'SIGKILL' });
  assert.ifError(installed.error);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  return installed.stdout.replace(/\s+/gu, ' ');
}

test('a new installation saves with the current engine when Codex cannot be checked', { ...linux, timeout: 420000 }, async t => {
  // This Codex gives no answer about its messages.
  const f = fixture(t, join('/', 'synthetic-missing'));
  if (!f) return;
  for (const text of [install(f), operator(f, ['status']).replace(/\s+/gu, ' ')]) {
    assert.match(text, /Codex local capture: on/);
    assert.match(text, /not been checked yet/);
    assert.doesNotMatch(text, /blocked|qualification_required|probe_failed/);
  }
  assert.ok(readdirSync(join(f.root, 'capture/codex')).some(name => name.startsWith('core-')), 'the current engine saves');
});

test('installed status follows the verdict, recent skips and causes of blocks', { ...linux, timeout: 420000 }, async t => {
  const f = fixture(t);
  if (!f) return;
  install(f);
  const status = () => operator(f, ['status']).replace(/\s+/gu, ' ');
  const cache = join(f.root, 'capture-support/codex/qualification');
  const current = readJSON(join(cache, readdirSync(cache).find(name => /^[a-f0-9]{64}\.json$/u.test(name))));
  const binaryPath = join(f.parent, 'unchecked');
  writeFileSync(binaryPath, 'synthetic', { mode: 0o700 });
  const host = { binaryPath, kind: 'app-server', identity: await binaryIdentity(binaryPath) };
  const write = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  write(join(cache, 'observed-app-server.json'), host);
  write(join(cache, attemptName(host.identity)), { identity: host.identity, status: 'failed',
    reason: 'probe_failed', at: Date.now(), retryAfter: Date.now() + 300000 });
  const initial = status();
  assert.match(initial, /Codex local capture: on/);
  assert.match(initial, /not been checked yet/);
  assert.doesNotMatch(initial, /probe_failed|qualification_required/);
  assert.equal(await codexCaptureNeedsQualification(f.root, { env: f.env }, { requireQualified: true }), false);
  const other = join(cache, current.identity + '.json');
  write(other, { ...current, status: 'changed' });
  assert.match(status(), /Saving is paused until/);
  write(join(cache, host.identity + '.json'), { ...current, identity: host.identity });
  assert.doesNotMatch(status(), /Saving is paused until|not been checked yet/);

  const root = join(f.root, 'capture/codex'), directory = join(root, readdirSync(root).find(name => name.startsWith('core-')));
  const { executable } = readJSON(join(directory, 'binding.json'));
  const { noteFormat, noteBlockCause, markClearOnceBlock } = await import(join(dirname(executable), 'capture-state.mjs'));
  const counter = join(directory, 'format-skips.json');
  await noteFormat(directory, true);
  await noteFormat(directory, true);
  assert.doesNotMatch(status(), /some recent content/);
  await noteFormat(directory, true);
  assert.match(status(), /some recent content/);
  const saved = readJSON(counter);
  write(counter, { ...saved, revision: 'earlier' });
  assert.doesNotMatch(status(), /some recent content/);
  write(counter, { ...saved, at: Date.now() - 8 * 86400000 });
  assert.doesNotMatch(status(), /some recent content/);
  rmSync(counter);

  const sessions = join(root, 'state/sessions');
  mkdirSync(sessions, { mode: 0o700, recursive: true });
  const key = Buffer.from(readFileSync(join(root, 'identity.key'), 'utf8').trim(), 'hex');
  for (const [index, blockedReason] of ['source_unavailable', 'capture_refused', 'source_unavailable',
    'capture_refused', 'source_changed', 'source_changed'].entries()) {
    const sessionKey = String(index).repeat(64), file = join(sessions, sessionKey + '.json');
    const identity = { sessionKey, directory: sessions, client: 'codex', key };
    const cursor = { sessionKey, blockedReason, offset: 42, source: { identity: sessionKey, anchor: { commitment: sessionKey } } };
    if (index < 2) await noteBlockCause(identity, cursor, blockedReason);
    if (blockedReason === 'source_unavailable') await markClearOnceBlock(identity, cursor, blockedReason);
    write(file, cursor);
    if (index === 5) utimesSync(file, 1, 1);
  }
  const summary = status();
  assert.match(summary, /1 conversations stopped where/);
  assert.match(summary, /1 conversations are not saved/);
  assert.match(summary, /3 conversations stopped and do not continue/);
  // While nothing is saved, no line promises that new conversations are.
  write(join(cache, host.identity + '.json'), { ...current, identity: host.identity, status: 'changed' });
  const changed = status();
  assert.match(changed, /Saving is paused until/);
  assert.match(changed, /1 conversations stopped where/);
  assert.doesNotMatch(changed, /stopped and do not continue/);
});
