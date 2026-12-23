import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { captureLock } from '../core-local/capture-lock.mjs';

const linux = { skip: process.platform !== 'linux', timeout: 240000 };

async function engine(t) {
  const { path } = createTestWorkspace(t);
  const f = await installerFixture(t, { db: join(path, 'legacy.sqlite') });
  await f.setEngine("console.log(JSON.stringify(args[1] === 'stop' ? { still_running: 0 } : { daemons: [] }));");
  const out = join(path, 'candidate'), manifest = buildCoreLocalCandidate(out);
  const app = join(f.root, 'engine', manifest.engineId, 'app', 'node_modules');
  mkdirSync(app, { recursive: true, mode: 0o700 });
  execFileSync('tar', ['-xzf', join(out, manifest.archive.filename), '-C', app]);
  const packaged = join(app, manifest.package.name);
  renameSync(join(app, 'package'), packaged);
  const executable = join(packaged, 'packaging/core-local/capture-cli.mjs');
  const installationDirectory = join(f.root, 'capture', 'claude');
  const sourceRoot = join(f.home, 'sources'), pluginRoot = join(f.home, 'support');
  const usageRoot = join(f.root, 'usage'), clientConfigPath = join(f.home, 'hooks.json');
  for (const dir of [dirname(installationDirectory), sourceRoot, pluginRoot, usageRoot]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(clientConfigPath, '{}\n', { mode: 0o600 });
  const { ownerId } = JSON.parse(readFileSync(join(f.root, 'installation.json')));
  assert.equal((await initLocalRawStore({ databasePath: f.database })).status, 'initialized');
  const prepared = await setupLocalRaw({ version: 'local-raw-setup-request-v1', installationDirectory,
    databasePath: f.database, namespace: { ownerId, scope: 'personal', projectId: null }, client: 'claude-code',
    sourceRoot, clientConfigPath, usageRoot, installation: { pluginRoot }, rawMode: 'local-plain-v1',
    rawCapBytes: 1_000_000, dailyCap: 20, providerApiKeyEnv: 'OPENAI_API_KEY', plaintextRawConsent: true,
    foregroundConsent: true, interpretationConsent: false });
  assert.equal(prepared.status, 'prepared');
  assert.equal((await createLocalRawSetup({ installationDirectory }).activate()).status, 'active');
  const options = { root: f.root, manifest, env: f.env, captureClient: 'claude' };
  await runLocalCutover({ ...options, action: 'prepare' });
  const { targetPath } = await runLocalCutover({ ...options, action: 'activate-capture' });
  const directory = join(installationDirectory, readdirSync(installationDirectory).find(name => name.startsWith('core-')));
  let count = 0;
  return { lock: join(installationDirectory, '.setup.lock'),
    conversation(id, env = {}) {
      const transcript = join(sourceRoot, id + '.jsonl');
      const append = row => appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...row }) + '\n', { mode: 0o600 });
      return {
        // Claude Code creates the file after the start event.
        say: text => append({ type: 'user', uuid: `aaaaaaaa-aaaa-4aaa-8aaa-${String(++count).padStart(12, '0')}`, promptSource: 'typed',
          message: { content: [{ type: 'text', text }] } }),
        tool: () => append({ type: 'user', uuid: 'tool', toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } }),
        async hook(event) {
          const child = spawn(process.execPath, [executable, 'hook', '--installation', directory, '--event', event],
            { env: { ...f.env, ...env }, stdio: ['pipe', 'ignore', 'pipe'] });
          let errors = '';
          child.stderr.on('data', chunk => { errors += chunk; });
          child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: id, transcript_path: transcript,
            ...(event === 'SessionStart' && { source: 'startup' }) }));
          const [code] = await once(child, 'close');
          assert.equal(code, 0, errors);
        },
      };
    },
    saved() {
      const db = new DatabaseSync(targetPath, { readOnly: true });
      try { return db.prepare('SELECT content FROM cairn_raw_messages').all().map(row => JSON.parse(row.content)).sort(); }
      finally { db.close(); }
    } };
}

test('a conversation that starts while another one is being saved is saved from its first message', linux, async t => {
  const f = await engine(t), { hook, say } = f.conversation('new');
  let start;
  await captureLock(f.lock, async () => {
    // A headless run is never saved, so it does not wait.
    const from = performance.now();
    await f.conversation('script', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }).hook('SessionStart');
    assert.ok(performance.now() - from < 20000);
    start = hook('SessionStart');
    await delay(2000);
  });
  await start;
  say('the first message');
  await hook('Stop');
  assert.deepEqual(f.saved(), ['the first message']);
});

test('six conversations that start while a long turn is being saved are all saved', linux, async t => {
  const f = await engine(t), long = f.conversation('long'), starts = [1, 2, 3, 4, 5, 6];
  await long.hook('SessionStart');
  long.say('long: question');
  for (let i = 0; i < 20; i++) long.tool();
  long.say('long: next question');
  const saving = long.hook('Stop');
  while (!existsSync(f.lock)) await delay(5);
  await Promise.all(starts.map(n => f.conversation('new-' + n).hook('SessionStart')));
  await saving;
  for (const n of starts) {
    const { hook, say } = f.conversation('new-' + n);
    say(`${n}: first`);
    await hook('Stop');
  }
  assert.deepEqual(f.saved(), [...starts.map(n => `${n}: first`), 'long: next question', 'long: question']);
});
