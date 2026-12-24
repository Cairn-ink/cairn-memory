import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import { qualifyBinary } from '../../integrations/codex/qualification.mjs';
import { SERDE_MARKERS } from '../../integrations/codex/schema-evidence.mjs';
import { countUnclearRuns } from '../../integrations/codex/unclear-runs.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import * as reader from '../core-local/capture-codex-qualification.mjs';
import { captureLock } from '../core-local/capture-lock.mjs';

const readJSON = path => JSON.parse(readFileSync(path, 'utf8'));
const evidence = readJSON(new URL('../../integrations/codex/test/fixtures/binary-0.167.2/format.json', import.meta.url));

// The packaged hook in an installed engine. Only the search for the parent
// process is replaced, and the program in its place is known already.
async function installedHook(t) {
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
  const config = join(support, 'installation.json'), binaryPath = join(support, 'codex');
  // The hook refuses a program that somebody else could change.
  copyFileSync('/bin/sh', binaryPath);
  writeFileSync(config, '{}\n', { mode: 0o600 });
  writeFileSync(clientConfigPath, '{}\n', { mode: 0o600 });
  const host = { binaryPath, kind: 'cli', identity: await reader.binaryIdentity(binaryPath) };
  await qualifyBinary(config, host, { collect: async () => ({ version: '0.167.2', evidence, binarySha256: '0'.repeat(64) }) });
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
  const module = pathToFileURL(join(dirname(executable), 'capture-codex-qualification.mjs')).href;
  const preload = running => 'data:text/javascript,' + encodeURIComponent(`import { registerHooks } from 'node:module';
    const source = ${JSON.stringify(`export * from ${JSON.stringify(module + '?original')};
      export const detectRunningHost = async () => (${JSON.stringify(running)});`)};
    registerHooks({ load: (url, context, next) => url === ${JSON.stringify(module)} ?
      { format: 'module', shortCircuit: true, source } : next(url, context) });`);
  let time = Date.parse('2026-12-23T01:00:00.000Z');
  return { directory, host, lock: join(installationDirectory, '.setup.lock'),
    // A script stands in for a Codex that has just updated itself. The hook checks it: it reports
    // its version, writes its schemas and carries the text that the check looks for.
    async update(version) {
      const path = join(support, 'updated');
      writeFileSync(path, `#!/bin/sh
case "$1" in
  --version) echo 'codex-cli ${version}' ;;
  app-server) cat > "$4/codex_app_server_protocol.schemas.json" <<'SCHEMAS'
${JSON.stringify({ definitions: { v2: evidence.appServer } })}
SCHEMAS
  ;;
esac
exit 0
${SERDE_MARKERS.join('\n')}
${Object.values(evidence.hooks).map(value => JSON.stringify(value, null, 2)).join('\n')}
`, { mode: 0o700 });
      return { binaryPath: path, kind: 'cli', identity: await reader.binaryIdentity(path) };
    },
    conversation(id, source = 'cli', version = '0.167.2') {
      const transcript = join(sourceRoot, id + '.jsonl');
      writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id, source, originator: 'codex-tui',
        cli_version: version, history_mode: 'paginated' } }) + '\n', { mode: 0o600 });
      return {
        say(text) {
          time += 60000;
          appendFileSync(transcript, JSON.stringify({ timestamp: new Date(time).toISOString(), type: 'event_msg', payload: {
            type: 'item_completed', thread_id: id, turn_id: 'turn', item: { id: text, type: 'UserMessage',
              content: [{ type: 'text', text }] } } }) + '\n');
        },
        async hook(event, running) {
          const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', preload(running), executable, 'hook', '--installation', directory,
            '--event', event], { env: f.env, stdio: ['pipe', 'pipe', 'pipe'] });
          let output = '';
          for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
          child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: id, transcript_path: transcript }));
          const [code] = await once(child, 'close');
          assert.deepEqual([code, output], [0, '']);
        },
      };
    },
    saved() {
      const db = new DatabaseSync(targetPath, { readOnly: true });
      try { return db.prepare('SELECT content FROM cairn_raw_messages ORDER BY occurred_at_ms').all().map(row => JSON.parse(row.content)); }
      finally { db.close(); }
    } };
}

test('a Codex that a person or a program could have started saves nothing, and its conversation is counted once',
  { skip: process.platform !== 'linux', timeout: 240000 }, async t => {
    const f = await installedHook(t), unclear = { ...f.host, execSession: true, unclear: true };
    // The former engine counts in the same place, so an upgrade keeps the number.
    const count = () => countUnclearRuns(dirname(f.directory));
    const known = f.conversation('known'), other = f.conversation('other'), script = f.conversation('script', 'exec');
    for (const conversation of [known, other]) await conversation.hook('UserPromptSubmit', f.host);
    known.say('first');
    await known.hook('Stop', unclear);
    await known.hook('Stop', unclear);
    assert.deepEqual(f.saved(), []);
    assert.equal(await count(), '1');
    // Neither a prompt, nor a program for certain, nor a conversation that is not saved anyway.
    await other.hook('UserPromptSubmit', unclear);
    await other.hook('Stop', { ...f.host, execSession: true });
    script.say('by a program');
    await script.hook('Stop', unclear);
    assert.equal(await count(), '1');
    other.say('second');
    await other.hook('Stop', f.host);
    assert.deepEqual(f.saved(), ['second']);
    assert.equal(await count(), '1');
    assert.doesNotMatch(readFileSync(join(dirname(f.directory), 'unclear-runs.json'), 'utf8'), /known|first/u);
  });

// The second time Codex has just updated itself. Until the new version has passed its check, nobody
// can read who began the conversation, so it can be a person.
for (const updated of [false, true])
test(`a person's question that looks like codex exec waits for its turn like any other${updated ? ', right after an update of Codex, too' : ''}`,
  { skip: process.platform !== 'linux', timeout: 240000 }, async t => {
    const f = await installedHook(t), question = 'exec format error, what is wrong?', version = updated ? '0.167.3' : '0.167.2';
    const running = { ...(updated ? await f.update(version) : f.host), newRun: true };
    const person = f.conversation('person', 'cli', version), script = f.conversation('script', 'exec', version);
    let start;
    await captureLock(f.lock, async () => {
      // codex exec itself is never saved, so it does not wait once its conversation can be read.
      const from = performance.now();
      if (!updated) await script.hook('UserPromptSubmit', running);
      assert.ok(performance.now() - from < 20000);
      start = person.hook('UserPromptSubmit', running);
      await delay(2000);
    });
    await start;
    for (const conversation of [person, script]) {
      conversation.say(question);
      await conversation.hook('Stop', running);
    }
    assert.deepEqual(f.saved(), [question]);
  });
