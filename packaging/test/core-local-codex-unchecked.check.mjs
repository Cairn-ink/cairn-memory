import { registerHooks, syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, rmSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import files from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import * as shared from '../../integrations/codex/qualification.mjs';
import { clearPositions } from '../../packages/setup/lib/local-capture.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
// The address keeps this copy apart from the module that the hook loads later, with a replaced part.
import { attemptName } from '../core-local/capture-codex-qualification.mjs?original';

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
  const originalHost = await program(f.home, config, '0.167.2');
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

  // Replace parent discovery and simulate a failed launch.
  const controls = 'data:text/javascript,export const state = {}';
  const { state } = await import(controls);
  const binaryPath = join(f.home, 'unchecked');
  writeFileSync(binaryPath, 'synthetic', { mode: 0o700 });
  state.host = { binaryPath, kind: 'cli', identity: await shared.binaryIdentity(binaryPath) };
  const hooks = registerHooks({ load(url, context, next) {
    const original = JSON.stringify(url + '?original');
    const replace = source => ({ format: 'module', shortCircuit: true,
      source: `import { state } from '${controls}'; export * from ${original}; ${source}` });
    if (url.endsWith('/capture-codex-qualification.mjs')) {
      return replace('export const detectRunningHost = async () => state.host;');
    }
    if (url.endsWith('/capture-dispatch.mjs')) {
      return replace(`import { dispatchCapture as dispatch } from ${original};
        export async function dispatchCapture(...args) {
          if (state.busy) return { status: 'busy' };
          const result = await dispatch(...args), after = state.after;
          delete state.after;
          after?.();
          return result;
        }`);
    }
    if (url.endsWith('/capture-state.mjs')) {
      return replace(`import { writeCursor as write } from ${original};
        export async function writeCursor(identity, cursor) {
          await write(identity, cursor);
          state.positions?.push(structuredClone(cursor));
        }`);
    }
    if (url.endsWith('/capture-codex-check.mjs')) {
      return replace(`import { checkCodexHost as check, runCodexCheck } from ${original};
        export const checkCodexHost = (config, host) => check(config, host, {
          wait: 10,
          launch() {
            state.calls++;
            if (state.mode === 'slow') return;
            if (state.mode === 'probe') return runCodexCheck(config, host, { collect() { throw new Error('probe'); } });
            throw new Error('synthetic');
          }
        });`);
    }
    return next(url, context);
  } });
  t.after(() => hooks.deregister());
  const { runBoundCapture } = await import('../core-local/capture-hook.mjs');
  let time = Date.now();
  const cache = join(support, 'qualification');
  const other = readJSON(join(cache, originalHost.identity + '.json'));
  return { state, cache, other, directory, config, originalHost, executable,
    conversation(id, version = '0.179.0') {
      const transcript = join(sourceRoot, id + '.jsonl');
      writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id, source: 'cli', originator: 'codex-tui',
        cli_version: version, history_mode: 'paginated' } }) + '\n', { mode: 0o600 });
      return {
        async withoutTranscript(action) {
          const text = readFileSync(transcript);
          rmSync(transcript);
          try { return await action(); } finally { writeFileSync(transcript, text, { mode: 0o600 }); }
        },
        end(text) {
          const bytes = readFileSync(transcript);
          return bytes.indexOf(10, bytes.indexOf(JSON.stringify({ id: text }).slice(1, -1))) + 1;
        },
        async halfWritten(action) {
          const text = readFileSync(transcript);
          writeFileSync(transcript, text.subarray(0, -10));
          try { return await action(); } finally { writeFileSync(transcript, text); }
        },
        say(text, reply = false, change = () => {}) {
          time += 1000;
          const item = { id: text, type: reply ? 'AgentMessage' : 'UserMessage',
            content: [{ type: reply ? 'Text' : 'text', text }] };
          const row = { timestamp: new Date(time).toISOString(), type: 'event_msg',
            payload: { type: 'item_completed', thread_id: id, turn_id: 'turn', item } };
          change(row, item);
          appendFileSync(transcript, JSON.stringify(row) + '\n');
        },
        hook(event, extra = {}) {
          return runBoundCapture({ directory, executable, event, payload: {
            hook_event_name: event, session_id: id, transcript_path: transcript, ...extra } }, new AbortController().signal);
        },
      };
    },
    saved() {
      const db = new DatabaseSync(targetPath, { readOnly: true });
      try { return db.prepare('SELECT content FROM cairn_raw_messages ORDER BY occurred_at_ms').all().map(row => JSON.parse(row.content)); }
      finally { db.close(); }
    } };
}

test('unchecked local capture', linux, async t => {
  const f = await engine(t);
  const { state, cache, other, directory } = f, host = state.host;
  const counter = join(directory, 'format-skips.json');
  const verdict = join(cache, other.identity + '.json');
  const change = () => writeFileSync(verdict, JSON.stringify({ ...other, status: 'changed' }));
  const reset = () => writeFileSync(verdict, JSON.stringify(other));
  const attempt = join(cache, attemptName(host.identity));
  async function first(id, allowed) {
    const m = f.conversation(id);
    await m.hook('UserPromptSubmit');
    m.say(id);
    await m.hook('Stop');
    assert.equal(f.saved().includes(id), allowed, id);
  }

  for (const mode of ['slow', 'probe', 'launch']) for (const blocked of [false, true]) {
    const name = mode + (blocked ? '-changed' : '-unchecked');
    await t.test(name, async () => {
      state.mode = mode;
      state.calls = 0;
      rmSync(attempt, { force: true });
      if (blocked) change(); else reset();
      await first(name, !blocked);
      assert.equal(state.calls, 1);
      assert.equal(readJSON(attempt).reason, { slow: 'qualification_pending', probe: 'probe_failed', launch: 'launch_failed' }[mode]);
    });
  }

  await t.test('only a qualified host overrides another changed verdict', async () => {
    state.host = await program(dirname(host.binaryPath), f.config, '1.1.0');
    await first('qualified', true);
    state.host = host;
    writeFileSync(verdict, JSON.stringify({ ...other, policy: '0'.repeat(64), status: 'changed' }));
    await first('stale', true);
    writeFileSync(verdict, '{');
    await first('corrupt', false);
    reset();
    chmodSync(cache, 0o755);
    try { await first('unsafe', false); } finally { chmodSync(cache, 0o700); }
  });

  await t.test('parent, binary and exec restrictions', async () => {
    state.host = undefined;
    await first('missing', false);
    state.host = { ...host, identity: 'a'.repeat(64) };
    await first('replaced', false);
    state.host = { ...host, execSession: true };
    await first('exec', false);
    // Another user owns the program, or root does. Only the answer about its owner is replaced.
    const { stat } = files;
    for (const [id, uid] of [['foreign', process.getuid() + 1], ['root', 0]]) {
      rmSync(attempt, { force: true });
      state.host = host;
      files.stat = async (...args) => {
        const info = await stat(...args);
        if (args[0] === host.binaryPath && typeof info.uid === 'number') info.uid = uid;
        return info;
      };
      syncBuiltinESMExports();
      try { await first(id, uid === 0); }
      finally { files.stat = stat; syncBuiltinESMExports(); }
      assert.equal(readJSON(attempt).reason, uid === 0 ? 'launch_failed' : 'unsafe_binary');
    }
  });

  await t.test('changed pauses existing and new conversations at different positions', async () => {
    const old = f.conversation('old'), fresh = f.conversation('fresh');
    await old.hook('UserPromptSubmit');
    old.say('before');
    await old.hook('Stop');
    change();
    for (const [m, text] of [[old, 'catch up'], [fresh, 'leave out']]) {
      await m.hook('UserPromptSubmit');
      m.say(text);
      await m.hook('Stop');
      assert.ok(!f.saved().includes(text));
    }
    reset();
    await old.hook('Stop');
    await fresh.hook('UserPromptSubmit');
    fresh.say('after');
    await fresh.hook('Stop');
    assert.deepEqual(f.saved().slice(-3), ['before', 'catch up', 'after']);
  });

  await t.test('Codex changes while dispatch is busy', async () => {
    const m = f.conversation('busy');
    state.host = f.originalHost;
    await m.hook('UserPromptSubmit');
    m.say('in flight');
    state.busy = true;
    assert.equal((await m.hook('Stop')).reason, 'busy');
    state.busy = false;
    state.host = await program(dirname(host.binaryPath), f.config, '0.179.0');
    m.say('continues');
    await m.hook('Stop');
    await m.hook('Stop');
    assert.deepEqual(f.saved().slice(-2), ['in flight', 'continues']);
    state.host = host;
  });

  await t.test('a check that ends while a conversation is being saved stops the rest', async () => {
    const m = f.conversation('midway'), saved = () => f.saved().filter(text => text.startsWith('midway '));
    await m.hook('UserPromptSubmit');
    m.say('midway unread', false, row => { row.type = 'future'; row.payload.item.type = 'UserMessage'; });
    await m.hook('Stop');
    const { count } = readJSON(counter);
    m.say('midway first');
    m.say('midway second');
    state.after = change;
    await m.hook('Stop');
    assert.deepEqual(saved(), ['midway first']);
    // What was saved until then does not show that everything can be read again.
    assert.equal(readJSON(counter).count, count);
    reset();
    await m.hook('Stop');
    assert.deepEqual(saved(), ['midway first', 'midway second']);
    assert.ok(!existsSync(counter));
  });

  await t.test('what Codex says before the first line is complete is remembered', async () => {
    const m = f.conversation('half');
    await m.halfWritten(async () => {
      assert.equal((await m.hook('SessionStart', { source: 'startup', ephemeral: true })).reason, 'partial_record');
    });
    await m.hook('UserPromptSubmit');
    m.say('half');
    assert.equal((await m.hook('Stop')).reason, 'capture_refused');
    assert.ok(!f.saved().includes('half'));
  });

  await t.test('a prompt does not wait for its turn while no check is due', async () => {
    const { statusIsCurrent } = await import('../core-local/capture-codex-check.mjs');
    rmSync(attempt, { force: true });
    state.mode = 'launch';
    await f.conversation('early').hook('UserPromptSubmit');
    assert.equal(await statusIsCurrent(f.config, host), true);
    writeFileSync(attempt, JSON.stringify({ ...readJSON(attempt), at: 1, retryAfter: 2 }));
    assert.equal(await statusIsCurrent(f.config, host), false);
    // Status says already that this program changed its format.
    const own = join(cache, host.identity + '.json');
    writeFileSync(own, JSON.stringify({ ...other, identity: host.identity, status: 'changed' }), { mode: 0o600 });
    assert.equal(await statusIsCurrent(f.config, host), true);
    rmSync(own);
  });

  await t.test('an unread message is remembered at every step of a long turn', async () => {
    const m = f.conversation('long');
    await m.hook('UserPromptSubmit');
    for (let row = 0; row < 255; row++) m.say('long ' + row, false, line => { line.type = 'other'; line.payload = {}; });
    m.say('long unread', false, (_, item) => { item.future = true; });
    for (let row = 0; row < 40; row++) m.say('long ' + row, false, line => { line.type = 'other'; line.payload = {}; });
    m.say('long unread too', false, (_, item) => { item.future = true; });
    m.say('long reply', true);
    rmSync(counter, { force: true });
    const count = () => existsSync(counter) ? readJSON(counter).count : 0, end = m.end('long reply');
    let at = 0, steps = 0;
    for (let tries = 0; at < end; tries++) {
      assert.ok(tries < 20, 'a slow computer needs a few hooks');
      const before = count();
      state.positions = [];
      await m.hook('Stop');
      for (const { offset, suppressReplies } of state.positions) {
        assert.equal(suppressReplies === true, offset >= m.end('long unread'), String(offset));
        at = offset;
        steps++;
      }
      // One hook counts once, however many messages it left out.
      assert.ok(count() <= before + 1);
    }
    delete state.positions;
    assert.ok(steps >= 2 && count() >= 1);
    m.say('long next');
    m.say('long answer', true);
    await m.hook('Stop');
    assert.deepEqual(f.saved().filter(text => text.startsWith('long ')), ['long next', 'long answer']);
  });

  for (const [name, extra] of [['no transcript', {}], ['no transcript path', { transcript_path: null }],
    ['nothing about a transcript', { transcript_path: undefined }]]) for (const refused of [true, false]) {
    await t.test(`${name}, ${refused ? 'and Codex says not to keep it' : 'and nothing else'}`, async () => {
      const id = name.replaceAll(' ', '-') + '-' + refused, m = f.conversation(id);
      await m.withoutTranscript(() => m.hook('SessionStart', { source: 'startup', ...extra, ...(refused && { ephemeral: true }) }));
      await m.hook('UserPromptSubmit');
      m.say(id);
      await m.hook('Stop');
      assert.equal(f.saved().includes(id), !refused);
    });
  }

  await t.test('turning saving off and on does not lift a refusal', async () => {
    const refuse = { ephemeral: true }, chats = {};
    for (const id of ['refused first', 'refused later', 'never refused']) {
      const m = chats[id] = f.conversation(id.replace(' ', '-'));
      await m.hook('SessionStart', { source: 'startup', ...(id === 'refused first' && refuse) });
      m.say(id + ' before');
      await m.hook('Stop', id === 'refused later' ? refuse : {});
    }
    await clearPositions(join(f.directory, '../state'));
    for (const [id, m] of Object.entries(chats)) {
      const outcome = await m.hook('UserPromptSubmit');
      assert.equal(outcome.reason, id === 'never refused' ? undefined : 'capture_refused');
      m.say(id + ' after');
      await m.hook('Stop');
    }
    assert.deepEqual(f.saved().filter(text => text.includes(' refused ') || text.startsWith('refused ')),
      ['never refused before', 'never refused after']);
  });

  for (const [field, change] of [
    ['record', row => { row.type = 'future'; }],
    ['event', row => { row.payload.type = 'future'; }],
    ['item', (_, item) => { item.type = 'FutureMessage'; }],
    ['part', (_, item) => { item.content[0].type = 'future'; }],
    ['phase', (_, item) => { item.phase = 'future'; }],
    ['extra', (_, item) => { item.future = true; }],
    ['moderation', (_, item) => { item.moderation = { moderated: 'future' }; }],
    ['display', (_, item) => { item.moderation = { moderated: false, display: 'hidden' }; }],
    ['marked', (_, item) => { item.moderation = { moderated: true }; }],
  ]) for (const reply of [false, true]) {
    const silent = ['moderation', 'display', 'marked'].includes(field);
    if (silent && !reply || field === 'item' && reply) continue;
    const id = field + (reply ? '-reply' : '-user');
    await t.test(id, async () => {
      const { say, hook } = f.conversation(id);
      assert.deepEqual(await hook('UserPromptSubmit'), { status: 'ready' });
      const count = existsSync(counter) ? readJSON(counter).count : 0;
      say(id + ' omitted', reply, change);
      say(id + ' reply', true);
      say(id + ' next');
      say(id + ' answer', true);
      await hook('Stop');
      await hook('Stop');
      assert.deepEqual(f.saved().filter(text => text.startsWith(id + ' ')),
        [...(reply ? [id + ' reply'] : []), id + ' next', id + ' answer']);
      if (silent) assert.ok(!existsSync(counter));
      else assert.equal(readJSON(counter).count, count + 1);
    });
  }
});
