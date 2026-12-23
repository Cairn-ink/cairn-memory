import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import * as shared from '../../integrations/codex/qualification.mjs';
import { SERDE_MARKERS } from '../../integrations/codex/schema-evidence.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { checkCodexHost, codexCheckStatus, runCodexCheck } from '../core-local/capture-codex-check.mjs';
import * as reader from '../core-local/capture-codex-qualification.mjs';
import { captureLock } from '../core-local/capture-lock.mjs';

const linux = { skip: process.platform !== 'linux', timeout: 240000 };
const readJSON = path => JSON.parse(readFileSync(path, 'utf8'));
const sha = text => createHash('sha256').update(text).digest('hex');
const evidence = readJSON(new URL('../../integrations/codex/test/fixtures/binary-0.167.2/format.json', import.meta.url));
const qualified = { status: 'qualified', reason: 'qualified' };

// A script stands in for Codex. It reports a version, writes its schemas and
// carries the text that the check looks for in the bytes of the real program.
async function program(path, { release = '', format = evidence, note = '' } = {}) {
  rmSync(path, { force: true });
  writeFileSync(path, `#!/bin/sh
echo "$1" >> '${path}.runs'
while [ -n '${release}' ] && [ ! -e '${release}' ]; do sleep 0.05; done
case "$1" in
  --version) echo 'codex-cli 0.167.2' ;;
  app-server) cat > "$4/codex_app_server_protocol.schemas.json" <<'SCHEMAS'
${JSON.stringify({ definitions: { v2: format.appServer } })}
SCHEMAS
  ;;
esac
exit 0
${note}
${SERDE_MARKERS.join('\n')}
${Object.values(format.hooks).map(value => JSON.stringify(value, null, 2)).join('\n')}
`, { mode: 0o700 });
  return { binaryPath: path, kind: 'app-server', identity: await reader.binaryIdentity(path) };
}
const checks = path => existsSync(path + '.runs') ?
  readFileSync(path + '.runs', 'utf8').split('\n').filter(line => line === '--version').length : 0;

// A test cannot give a file to another user. Only the answer about its owner is replaced.
const replaceOwner = (files, sync, path, uid) => {
  const { stat } = files;
  files.stat = async (...args) => {
    const info = await stat(...args);
    if (args[0] === path) info.uid = uid;
    return info;
  };
  sync();
  return () => { files.stat = stat; sync(); };
};
const otherUser = process.getuid?.() + 1;
const goodResult = { collect: async () => ({ version: '0.167.2', evidence, binarySha256: '0'.repeat(64) }) };

function workspace(t) {
  const { path } = createTestWorkspace(t, { prefix: 'codex-check-' });
  const support = join(path, 'support'), config = join(support, 'installation.json');
  mkdirSync(support, { mode: 0o700 });
  writeFileSync(config, '{}\n', { mode: 0o600 });
  return { path, support, config, codex: join(path, 'codex'),
    // Another list of formats gives another name.
    attempt: host => join(support, 'qualification', sha(sha(JSON.stringify(reader.KNOWN_FORMATS)) + host.identity) + '.local-attempt.json') };
}

async function settled(config) {
  for (let i = 0; i < 400; i++) {
    const status = await codexCheckStatus(config);
    if (status.status !== 'pending') return status;
    await delay(50);
  }
  assert.fail('the check did not finish');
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
  const config = join(support, 'installation.json'), codex = join(f.home, 'codex');
  writeFileSync(config, '{}\n', { mode: 0o600 });
  writeFileSync(clientConfigPath, '{}\n', { mode: 0o600 });
  // The previous engine admits an installation only after one completed check.
  await shared.qualifyBinary(config, await program(join(f.home, 'earlier'), { note: 'earlier' }));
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

  // Only the search for the parent process is replaced. The packaged hook
  // starts the packaged check, which runs the program on its own.
  const reader = pathToFileURL(join(dirname(executable), 'capture-codex-qualification.mjs')).href;
  const preload = (host, owner) => 'data:text/javascript,' + encodeURIComponent(`import files from 'node:fs/promises';
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    ${owner === undefined ? '' : `(${replaceOwner})(files, syncBuiltinESMExports, ${JSON.stringify(host.binaryPath)}, ${owner});`}
    const source = ${JSON.stringify(`export * from ${JSON.stringify(reader + '?original')};
      export const detectRunningHost = async () => (${JSON.stringify(host)});`)};
    registerHooks({ load: (url, context, next) => url === ${JSON.stringify(reader)} ?
      { format: 'module', shortCircuit: true, source } : next(url, context) });`);
  let time = Date.parse('2026-12-23T01:00:00.000Z');
  return { root: f.root, home: f.home, config, codex,
    conversation(id, env = {}) {
      const transcript = join(sourceRoot, id + '.jsonl');
      writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id, source: 'cli', originator: 'codex-tui',
        cli_version: '0.167.2', history_mode: 'paginated' } }) + '\n', { mode: 0o600 });
      return {
        say(text) {
          time += 60000;
          appendFileSync(transcript, JSON.stringify({ timestamp: new Date(time).toISOString(), type: 'event_msg', payload: {
            type: 'item_completed', thread_id: id, turn_id: 'turn', item: { id: text, type: 'UserMessage',
              content: [{ type: 'text', text }] } } }) + '\n');
        },
        async hook(event, host, owner) {
          const child = spawn(process.execPath, ['--import', preload(host, owner), executable, 'hook', '--installation', directory,
            '--event', event], { env: { ...f.env, ...env }, stdio: ['pipe', 'ignore', 'pipe'] });
          let errors = '';
          child.stderr.on('data', chunk => { errors += chunk; });
          child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: id, transcript_path: transcript }));
          const [code] = await once(child, 'close');
          assert.equal(code, 0, errors);
        },
      };
    },
    saved() {
      const db = new DatabaseSync(targetPath, { readOnly: true });
      try { return db.prepare('SELECT content FROM cairn_raw_messages ORDER BY occurred_at_ms').all().map(row => JSON.parse(row.content)); }
      finally { db.close(); }
    } };
}

test('the check and the hook recognize the same Codex formats', () => {
  assert.deepEqual(reader.KNOWN_FORMATS, shared.KNOWN_FORMATS);
});

test('saving continues after Codex replaces its own program, without setup', linux, async t => {
  const f = await engine(t), { say, hook } = f.conversation('synthetic-session');
  const met = join(dirname(f.config), 'qualification', 'observed-app-server.json');
  let host = await program(f.codex);

  // No check for a conversation that is not saved anyway.
  await hook('UserPromptSubmit', { ...host, execSession: true });
  writeFileSync(join(f.root, 'capture-settings.json'), JSON.stringify({ version: 1, clients: { codex: { enabled: false } } }),
    { mode: 0o600 });
  await hook('UserPromptSubmit', host);
  assert.equal(existsSync(met), false);
  rmSync(join(f.root, 'capture-settings.json'));

  // The first event of a new conversation meets a new program.
  await hook('UserPromptSubmit', host);
  say('first');
  await hook('Stop', host);
  assert.deepEqual(f.saved(), ['first']);
  assert.equal(checks(f.codex), 1);

  // Codex updates itself during the conversation, and the check takes longer than an event waits.
  const before = host.identity, release = join(f.root, 'release');
  host = await program(f.codex, { release, note: 'updated' });
  assert.notEqual(host.identity, before);
  say('second');
  await hook('UserPromptSubmit', host);
  await hook('Stop', host);
  assert.deepEqual(f.saved(), ['first', 'second']);
  assert.deepEqual(await codexCheckStatus(f.config), { status: 'pending', reason: 'qualification_pending' });
  writeFileSync(release, '');
  assert.deepEqual(await settled(f.config), qualified);
  say('third');
  await hook('Stop', host);
  await hook('Stop', host);
  assert.deepEqual(f.saved(), ['first', 'second', 'third']);
  assert.equal(checks(f.codex), 2);
});

test('a Codex event waits for its turn only when something could be lost', linux, async t => {
  const f = await engine(t), host = await program(f.codex), known = f.conversation('known');
  const updated = await program(join(f.home, 'updated'), { note: 'updated' });
  // Codex can run inside a headless Claude Code run and still be interactive.
  const fresh = f.conversation('new', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  await known.hook('UserPromptSubmit', host);
  const lock = join(f.root, 'capture/codex/.setup.lock');
  let waiting;
  await captureLock(lock, async () => {
    const from = performance.now();
    await known.hook('UserPromptSubmit', host);
    await f.conversation('script').hook('Stop', { ...host, execSession: true });
    assert.ok(performance.now() - from < 20000);
    waiting = [fresh.hook('UserPromptSubmit', host), known.hook('UserPromptSubmit', updated)];
    await delay(2000);
  });
  await Promise.all(waiting);
  assert.equal(checks(updated.binaryPath), 1);
  fresh.say('first');
  await fresh.hook('Stop', host);
  assert.deepEqual(f.saved(), ['first']);

  // Status must follow the program, also after a prompt in a known conversation.
  const statusAfterPrompt = async (next, owner) => {
    let prompt;
    await captureLock(lock, async () => {
      prompt = known.hook('UserPromptSubmit', next, owner);
      await delay(2000);
    });
    await prompt;
    return codexCheckStatus(f.config);
  };
  // Another process runs the same program, whose file is gone by now.
  writeFileSync(join(dirname(f.config), 'qualification/observed-app-server.json'),
    JSON.stringify({ ...host, binaryPath: join(f.home, 'gone') }));
  assert.deepEqual(await statusAfterPrompt(host), qualified);
  const foreign = await program(join(f.home, 'foreign'), { note: 'foreign' });
  await runCodexCheck(f.config, foreign, goodResult);
  assert.deepEqual(await statusAfterPrompt(foreign, otherUser), { status: 'failed', reason: 'unsafe_binary' });
});

test('only the event that starts a check waits for it, and not without limit', linux, async t => {
  const f = workspace(t), release = join(f.path, 'release'), host = await program(f.codex, { release });
  let check, starts = 0;
  const launch = (config, value) => { starts++; check = runCodexCheck(config, value); };
  const timed = async options => {
    const start = performance.now(), { status } = await checkCodexHost(f.config, host, options);
    assert.equal(status, 'pending');
    return performance.now() - start;
  };
  const first = await timed({ launch, wait: 2000 });
  assert.ok(first >= 2000 && first < 20000, String(first));
  const second = await timed({ launch, wait: 60000 });
  assert.ok(second < 2000, String(second));
  assert.equal(starts, 1);
  writeFileSync(release, '');
  await check;

  const updated = await program(f.codex, { note: 'updated' });
  assert.equal((await checkCodexHost(f.config, updated, { launch, wait: 60000 })).status, 'qualified');
});

test('a format that lacks what is read stops with a reason and is not checked again', linux, async t => {
  const f = workspace(t);
  const format = structuredClone(evidence);
  format.appServer.ThreadHistoryMode.enum = ['changed'];
  const host = await program(f.codex, { format });
  let starts = 0;
  const launch = (config, value) => { starts++; return runCodexCheck(config, value); };
  assert.equal((await checkCodexHost(f.config, host, { launch })).status, 'changed');
  assert.deepEqual(await codexCheckStatus(f.config), { status: 'failed', reason: 'format_changed' });
  const attempt = { ...readJSON(f.attempt(host)), retryAfter: 0 };
  writeFileSync(f.attempt(host), JSON.stringify(attempt), { mode: 0o600 });
  assert.equal((await checkCodexHost(f.config, host, { launch })).status, 'changed');
  assert.deepEqual([starts, checks(f.codex)], [1, 1]);

  // A release that knows other formats checks this program again.
  const result = join(f.support, 'qualification', host.identity + '.json');
  writeFileSync(result, JSON.stringify({ ...readJSON(result), policy: '0'.repeat(64) }), { mode: 0o600 });
  await checkCodexHost(f.config, host, { launch });
  assert.equal(starts, 2);
});

test('a check of the previous engine neither delays nor ends this one', linux, async t => {
  const f = workspace(t), release = join(f.path, 'release'), host = await program(f.codex, { release });
  const module = new URL('../../integrations/client/raw/local-codex-qualification.mjs', import.meta.url).href;
  const previousCheckFails = () => execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { runLocalQualification } = await import(${JSON.stringify(module)});
    await runLocalQualification(...${JSON.stringify([f.config, host])}, { collect: async () => { throw new Error('no answer'); } });`],
  { env: { HOME: f.path, PATH: '/usr/bin:/bin' } });
  await shared.observeHost(f.config, host);
  previousCheckFails();
  const note = readJSON(join(f.support, 'qualification', host.identity + '.local-attempt.json'));
  assert.ok(note.status === 'failed' && note.retryAfter > Date.now() + 200000);
  assert.deepEqual(await codexCheckStatus(f.config), { status: 'pending', reason: 'qualification_pending' });
  const checked = checkCodexHost(f.config, host, { launch(...args) { runCodexCheck(...args); }, wait: 60000 });
  while (!checks(f.codex)) await delay(20);
  previousCheckFails();
  await delay(300);
  writeFileSync(release, '');
  assert.equal((await checked).status, 'qualified');
});

test('a failed or lost check is repeated later, never at every event', linux, async t => {
  const f = workspace(t), host = await program(f.codex);
  const age = ms => {
    const attempt = readJSON(f.attempt(host));
    writeFileSync(f.attempt(host), JSON.stringify({ ...attempt, at: attempt.at - ms, retryAfter: attempt.retryAfter - ms }), { mode: 0o600 });
  };
  let started = 0;
  for (const [launch, status, reason, wait] of [
    [() => { throw new Error('no process'); }, 'failed', 'launch_failed', 300000],
    [(config, value) => runCodexCheck(config, value, { collect: async () => { throw new Error('no answer'); } }), 'failed', 'probe_failed', 300000],
    [() => {}, 'pending', 'qualification_pending', 120000],
    [async (config, value) => {
      await runCodexCheck(config, value);
      rmSync(join(dirname(config), 'qualification', value.identity + '.json'));
    }, 'pending', 'qualification_pending', 120000],
  ]) {
    const count = async (...args) => { started++; await launch(...args); };
    const before = started;
    for (let i = 0; i < 3; i++) assert.notEqual((await checkCodexHost(f.config, host, { launch: count, wait: 0 })).status, 'qualified');
    assert.equal(started, before + 1, reason);
    assert.deepEqual(await codexCheckStatus(f.config), { status, reason });
    age(wait - 1000);
    await checkCodexHost(f.config, host, { launch: count, wait: 0 });
    assert.equal(started, before + 1, reason);
    age(2000);
  }
  // A clock that was ahead must not hold the next check back.
  const attempt = readJSON(f.attempt(host)), future = Date.now() + 86400000;
  writeFileSync(f.attempt(host), JSON.stringify({ ...attempt, at: future, retryAfter: future + 1 }), { mode: 0o600 });
  await checkCodexHost(f.config, host, { launch: runCodexCheck });
  assert.equal((await checkCodexHost(f.config, host)).status, 'qualified');
  assert.deepEqual(await codexCheckStatus(f.config), qualified);
});

test('removing local memory during a check leaves nothing behind', linux, async t => {
  const f = workspace(t), host = await program(f.codex), folder = join(f.support, 'qualification');
  for (const removed of [f.config, f.support]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(f.config, '{}\n', { mode: 0o600 });
    await assert.rejects(runCodexCheck(f.config, host, { collect: async () => {
      rmSync(removed, { recursive: true });
      return { evidence, version: '0.167.2', binarySha256: '0'.repeat(64) };
    } }));
    assert.equal(existsSync(removed), false);
    assert.deepEqual(existsSync(folder) ? readdirSync(folder) : [], []);
  }
  let starts = 0;
  await checkCodexHost(f.config, host, { launch() { starts++; }, wait: 0 });
  assert.deepEqual([starts, existsSync(f.support)], [0, false]);
});

test('a program of another user is refused and reported', linux, async t => {
  const f = workspace(t), host = await program(f.codex);
  t.after(replaceOwner(files, syncBuiltinESMExports, f.codex, otherUser));
  // Setup looks at the format only, so a good result can exist before a hook meets this program.
  await shared.observeHost(f.config, host);
  await runCodexCheck(f.config, host, goodResult);
  assert.equal((await reader.cachedQualification(f.config, host)).status, 'qualified');
  assert.deepEqual(await codexCheckStatus(f.config), { status: 'failed', reason: 'unsafe_binary' });
  const observed = join(f.support, 'qualification/observed-app-server.json');
  const remove = () => writeFileSync(observed, JSON.stringify({ ...host, binaryPath: join(f.path, 'gone') }));
  // The good result is not used after the program is gone.
  remove();
  assert.deepEqual(await codexCheckStatus(f.config), { status: 'pending', reason: 'qualification_pending' });
  // A refusal by a hook stays known.
  assert.equal((await checkCodexHost(f.config, host)).status, 'unavailable');
  remove();
  assert.deepEqual(await codexCheckStatus(f.config), { status: 'failed', reason: 'unsafe_binary' });
});

test('a program that was installed with sudo is checked like any other', linux, async t => {
  const f = workspace(t), host = await program(f.codex);
  t.after(replaceOwner(files, syncBuiltinESMExports, f.codex, 0));
  assert.equal((await checkCodexHost(f.config, host, { launch: runCodexCheck })).status, 'qualified');
  assert.deepEqual(await codexCheckStatus(f.config), qualified);
});

test('status reports the last program that was met', linux, async t => {
  const f = workspace(t);
  assert.deepEqual(await codexCheckStatus(f.config), { status: 'pending', reason: 'qualification_required' });
  const cli = { ...await program(join(f.path, 'command'), { note: 'command' }), kind: 'cli' };
  await checkCodexHost(f.config, cli, { launch: runCodexCheck });
  assert.deepEqual(await codexCheckStatus(f.config), qualified);
  // The clock moved back since then.
  const future = new Date(Date.now() + 3600000);
  utimesSync(join(f.support, 'qualification/observed-cli.json'), future, future);
  const other = await program(f.codex);
  for (let i = 0; i < 20; i++) {
    await checkCodexHost(f.config, other, { launch() {}, wait: 0 });
    assert.deepEqual(await codexCheckStatus(f.config), { status: 'pending', reason: 'qualification_pending' });
    await checkCodexHost(f.config, cli);
    assert.deepEqual(await codexCheckStatus(f.config), qualified);
  }
  // Another process now has the number of the one that was met.
  await checkCodexHost(f.config, { ...cli, processPath: `/proc/${process.pid}/exe` });
  assert.deepEqual(await codexCheckStatus(f.config), qualified);
  // After an update, the next event checks the new program.
  await program(cli.binaryPath, { note: 'updated command' });
  assert.deepEqual(await codexCheckStatus(f.config), { status: 'pending', reason: 'qualification_pending' });
});
