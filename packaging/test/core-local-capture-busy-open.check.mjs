import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';

const content = 'Synthetic message for capture after the competing write.';
const lockStore = `
  import { DatabaseSync } from 'node:sqlite';
  const db = new DatabaseSync(process.argv[1]);
  db.exec('BEGIN IMMEDIATE');
  process.stdout.write('locked\\n');
  process.stdin.resume();
  process.stdin.once('end', () => {
    db.exec('COMMIT');
    db.close();
  });
`;

async function fixture(t) {
  const { path } = createTestWorkspace(t);
  const f = await installerFixture(t, { db: join(path, 'legacy.sqlite') });
  await f.setEngine("console.log(JSON.stringify(args[1] === 'stop' ? { still_running: 0 } : { daemons: [] }));");
  const out = join(path, 'candidate');
  const manifest = buildCoreLocalCandidate(out);
  const app = join(f.root, 'engine', manifest.engineId, 'app', 'node_modules');
  await mkdir(app, { recursive: true, mode: 0o700 });
  execFileSync('tar', ['-xzf', join(out, manifest.archive.filename), '-C', app]);
  const packaged = join(app, manifest.package.name);
  await rename(join(app, 'package'), packaged);
  const executable = join(packaged, 'packaging/core-local/capture-cli.mjs');
  const { runBoundCapture } = await import(pathToFileURL(join(dirname(executable), 'capture-hook.mjs')).href);
  const installationDirectory = join(f.root, 'capture', 'claude');
  const sourceRoot = join(f.home, 'sources'), pluginRoot = join(f.home, 'support');
  const usageRoot = join(f.root, 'usage'), clientConfigPath = join(f.home, 'hooks.json');
  for (const dir of [dirname(installationDirectory), sourceRoot, pluginRoot, usageRoot]) await mkdir(dir, { mode: 0o700 });
  const transcript = join(sourceRoot, 'session.jsonl');
  await writeFile(transcript, '', { mode: 0o600 });
  await writeFile(clientConfigPath, '{}\n', { mode: 0o600 });
  const { ownerId } = JSON.parse(await readFile(join(f.root, 'installation.json')));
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
  const directory = join(installationDirectory, (await readdir(installationDirectory)).find(name => name.startsWith('core-')));
  const hook = event => runBoundCapture({ directory, event, executable, payload: {
    hook_event_name: event, session_id: 'synthetic-session', transcript_path: transcript,
  } }, new AbortController().signal);
  assert.equal((await hook('SessionStart')).status, 'ready');
  const sessions = join(installationDirectory, 'state', 'sessions');
  const cursorPath = join(sessions, (await readdir(sessions)).find(name => /^[a-f0-9]{64}\.json$/u.test(name)));
  await appendFile(transcript, JSON.stringify({
    type: 'user', uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', timestamp: new Date().toISOString(),
    promptSource: 'typed', message: { content: [{ type: 'text', text: content }] },
  }) + '\n');
  const cursor = async () => JSON.parse(await readFile(cursorPath));
  const captured = async () => {
    const { openStorage } = await import(pathToFileURL(join(dirname(executable), 'adapter-slot.mjs')).href);
    const runtime = await openStorage(targetPath);
    try {
      const raw = await runtime.service.listRawMessages({ owner: ownerId, namespace: 'personal\0' }, { cursor: null, limit: 10 });
      return raw.items.map(item => item.content);
    } finally { await runtime.close(); }
  };
  return { targetPath, stop: () => hook('Stop'), cursor, captured };
}

for (const [releaseOnBusy, title] of [
  [true, 'Stop retries a busy storage open and captures after release'],
  [false, 'an expired Stop open leaves the cursor immediately retryable'],
]) {
  test(title, { skip: process.platform !== 'linux', timeout: 90_000 }, async t => {
    const f = await fixture(t);
    const writer = spawn(process.execPath, ['--input-type=module', '-e', lockStore, f.targetPath]);
    const closed = once(writer, 'close');
    writer.stdin.on('error', () => {});
    const lines = createInterface({ input: writer.stdout });
    let attempts = 0, firstBusyAt;
    const exec = DatabaseSync.prototype.exec;
    try {
      const [locked] = await Promise.race([once(lines, 'line'), closed]);
      assert.equal(locked, 'locked');
      t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
        try { return exec.call(this, sql); }
        catch (error) {
          if (sql === 'BEGIN IMMEDIATE' && (error.errcode & 0xff) === 5) {
            attempts++;
            firstBusyAt ??= performance.now();
            if (releaseOnBusy && attempts === 1) writer.stdin.end();
          }
          throw error;
        }
      });
      const first = await f.stop();
      assert.ok(attempts > 0, 'the capture open encountered the external writer');
      if (releaseOnBusy) assert.equal(first.status, 'progress', JSON.stringify(first));
      else {
        const cursor = await f.cursor();
        assert.deepEqual({ result: first, blockedReason: cursor.blockedReason },
          { result: { status: 'waiting', reason: 'busy' }, blockedReason: null });
        assert.ok(attempts > 1);
        assert.ok(performance.now() - firstBusyAt >= 950, 'attempts continued through the open budget');
        writer.stdin.end();
        assert.deepEqual(await closed, [0, null]);
        assert.equal((await f.stop()).status, 'progress');
      }
      assert.equal((await f.cursor()).pending, null);
      assert.deepEqual(await f.captured(), [content]);
    } finally {
      lines.close();
      writer.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    }
  });
}
