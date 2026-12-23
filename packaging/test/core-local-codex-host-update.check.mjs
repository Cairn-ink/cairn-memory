import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import * as shared from '../../integrations/codex/qualification.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';

const linux = { skip: process.platform !== 'linux', timeout: 240000 };
const readJSON = path => JSON.parse(readFileSync(path, 'utf8'));
const formats = Object.fromEntries(['0.167.2', '0.178.0'].map(version =>
  [version, readJSON(new URL(`../../integrations/codex/test/fixtures/binary-${version}/format.json`, import.meta.url))]));

async function program(path, config, version) {
  const binaryPath = join(path, version);
  writeFileSync(binaryPath, version, { mode: 0o700 });
  const host = { binaryPath, kind: 'cli', identity: await shared.binaryIdentity(binaryPath) };
  const format = structuredClone(formats[version === '0.167.2' ? version : '0.178.0']);
  if (version === '1.1.0') format.appServer.ThreadItem.description = 'extra';
  const result = await shared.qualifyBinary(config, host, { collect: async () => ({ version, evidence: format }) });
  assert.equal(result.status, 'qualified');
  return host;
}

async function engine(t) {
  const { path } = createTestWorkspace(t);
  const f = await installerFixture(t, { db: join(path, 'legacy.sqlite'), clients: ['codex'] });
  await f.setEngine("console.log(JSON.stringify(args[1] === 'stop' ? { still_running: 0 } : { daemons: [] }));");
  const out = join(path, 'candidate'), manifest = buildCoreLocalCandidate(out);
  const app = join(f.root, 'engine', manifest.engineId, 'app', 'node_modules');
  mkdirSync(app, { recursive: true, mode: 0o700 });
  execFileSync('tar', ['-xzf', join(out, manifest.archive.filename), '-C', app]);
  const packaged = join(app, manifest.package.name);
  renameSync(join(app, 'package'), packaged);
  const executable = join(packaged, 'packaging/core-local/capture-cli.mjs');
  const installationDirectory = join(f.root, 'capture', 'codex');
  const sourceRoot = join(f.home, 'sources'), support = join(f.home, 'support');
  const usageRoot = join(f.root, 'usage'), clientConfigPath = join(f.home, 'hooks.json');
  for (const dir of [dirname(installationDirectory), sourceRoot, support, usageRoot]) mkdirSync(dir, { mode: 0o700 });
  const config = join(support, 'installation.json');
  writeFileSync(config, '{}\n', { mode: 0o600 });
  writeFileSync(clientConfigPath, '{}\n', { mode: 0o600 });
  // The previous engine admits an installation only after one completed check.
  const original = await program(f.home, config, '0.167.2');
  const { ownerId } = readJSON(join(f.root, 'installation.json'));
  assert.equal((await initLocalRawStore({ databasePath: f.database })).status, 'initialized');
  const prepared = await setupLocalRaw({ version: 'local-raw-setup-request-v1', installationDirectory,
    databasePath: f.database, namespace: { ownerId, scope: 'personal', projectId: null }, client: 'codex',
    sourceRoot, clientConfigPath, usageRoot, installation: { qualificationConfigPath: config }, rawMode: 'local-plain-v1',
    rawCapBytes: 1_000_000, dailyCap: 20, providerApiKeyEnv: 'OPENAI_API_KEY', plaintextRawConsent: true,
    foregroundConsent: true, interpretationConsent: false });
  assert.equal(prepared.status, 'prepared');
  assert.equal((await createLocalRawSetup({ installationDirectory }).activate()).status, 'active');
  const options = { root: f.root, manifest, env: f.env, captureClient: 'codex' };
  await runLocalCutover({ ...options, action: 'prepare' });
  const { targetPath } = await runLocalCutover({ ...options, action: 'activate-capture' });
  const directory = join(installationDirectory, readdirSync(installationDirectory).find(name => name.startsWith('core-')));

  // Replace parent discovery and optionally simulate a busy first dispatch.
  const controls = 'data:text/javascript,export const state = {}';
  const { state } = await import(controls);
  state.host = original;
  const hooks = registerHooks({ load(url, context, next) {
    const original = JSON.stringify(url + '?original');
    const replace = source => ({ format: 'module', shortCircuit: true,
      source: `import { state } from '${controls}'; export * from ${original}; ${source}` });
    if (url.endsWith('/capture-codex-qualification.mjs')) {
      return replace('export const detectRunningHost = async () => state.host;');
    }
    if (url.endsWith('/capture-dispatch.mjs')) {
      return replace(`import { dispatchCapture as dispatch } from ${original};
        export const dispatchCapture = (...args) => state.busy ? { status: 'busy' } : dispatch(...args);`);
    }
    return next(url, context);
  } });
  t.after(() => hooks.deregister());
  const { runBoundCapture } = await import('../core-local/capture-hook.mjs');
  let time = Date.now();
  return { state, host: version => program(f.home, config, version),
    conversation(id, version) {
      const transcript = join(sourceRoot, id + '.jsonl');
      writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id, source: 'cli', originator: 'codex-tui',
        cli_version: version, history_mode: 'paginated' } }) + '\n', { mode: 0o600 });
      return {
        say(text) {
          time += 1000;
          appendFileSync(transcript, JSON.stringify({ timestamp: new Date(time).toISOString(), type: 'event_msg', payload: {
            type: 'item_completed', thread_id: id, turn_id: 'turn', item: { id: text, type: 'UserMessage',
              content: [{ type: 'text', text }] } } }) + '\n');
        },
        hook(event) {
          return runBoundCapture({ directory, executable, event, payload: {
            hook_event_name: event, session_id: id, transcript_path: transcript } }, new AbortController().signal);
        },
      };
    },
    cursor() {
      const root = join(installationDirectory, 'state');
      return readdirSync(root, { recursive: true }).filter(name => name.endsWith('.json'))
        .map(name => readJSON(join(root, name))).find(value => value.version === 'local-raw-cursor-v1');
    },
    saved() {
      const db = new DatabaseSync(targetPath, { readOnly: true });
      try { return db.prepare('SELECT content FROM cairn_raw_messages ORDER BY occurred_at_ms').all().map(row => JSON.parse(row.content)); }
      finally { db.close(); }
    } };
}

test('a prepared message survives a host update', linux, async t => {
  const f = await engine(t), { say, hook } = f.conversation('synthetic', '0.167.2');
  assert.deepEqual(await hook('UserPromptSubmit'), { status: 'ready' });
  say('first');
  f.state.busy = true;
  assert.deepEqual(await hook('Stop'), { status: 'waiting', reason: 'busy' });
  assert.equal(f.cursor().pending.state, 'prepared');
  assert.deepEqual(f.saved(), []);
  f.state.busy = false;
  f.state.host = await f.host('0.179.0');
  assert.deepEqual(await hook('Stop'), { status: 'progress' });
  assert.equal(f.cursor().pending, null);
  assert.deepEqual(f.saved(), ['first']);
  say('second');
  await hook('Stop');
  await hook('Stop');
  assert.deepEqual(f.saved(), ['first', 'second']);
});

test('local capture checks unlisted creators independently of the host', linux, async t => {
  const f = await engine(t);
  f.state.host = await f.host('0.157.0');
  const older = f.conversation('same-host', '0.157.0');
  assert.equal((await older.hook('UserPromptSubmit')).status, 'blocked');
  older.say('excluded');
  await older.hook('Stop');
  assert.deepEqual(f.saved(), []);
  f.state.host = await f.host('1.1.0');
  for (const [id, version] of [['old', '0.157.0'], ['invalid', 'bad'], ['new', '0.999.1-beta']]) {
    const { hook, say } = f.conversation(id, version);
    const start = await hook('UserPromptSubmit');
    assert.equal(start.status, id === 'new' ? 'ready' : 'blocked', JSON.stringify(start));
    say(id);
    await hook('Stop');
    assert.deepEqual(f.saved(), id === 'new' ? ['new'] : []);
  }
});
