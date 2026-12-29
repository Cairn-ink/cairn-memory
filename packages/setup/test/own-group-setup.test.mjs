import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findOwnGroup } from '../../../integrations/client/own-group.mjs';
import { header, item, session } from '../../../integrations/codex/test/helpers.mjs';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';

const skip = process.platform !== 'linux' ? 'Private groups require Linux' :
  findOwnGroup() === undefined ? 'Cannot establish a private primary group' : false;
const installer = fileURLToPath(new URL('../bin/memory.mjs', import.meta.url));
const json = path => JSON.parse(readFileSync(path, 'utf8'));

function fixture(t) {
  const { path: parent } = createTestWorkspace(t, { prefix: 'own-group-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin'), root = join(home, '.cairn-memory');
  const env = { HOME: home, PATH: bin, TMPDIR: parent, LANG: 'C.UTF-8', CAIRN_SETUP_NPM_OFFLINE: '1',
    CAIRN_SETUP_NPM_CACHE: process.env.CAIRN_SETUP_NPM_CACHE };
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(bin, { mode: 0o700 });
  const formatEvidence = fileURLToPath(new URL('../../../integrations/codex/test/fixtures/', import.meta.url));
  for (const name of ['claude', 'codex']) {
    const state = join(parent, name + '.json');
    writeFileSync(state, JSON.stringify(name === 'claude' ? {} : { version: '0.167.2', formatEvidence }));
    let source = '#!' + process.execPath + '\n' + fixtureBinaryGuard(parent) +
      'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
      readFileSync(new URL('./fake-' + name + '.mjs', import.meta.url), 'utf8');
    if (name === 'codex') {
      const evidence = json(join(formatEvidence, 'binary-0.167.2/format.json'));
      source += '\n/*\n' + Object.values(evidence.hooks).map(value => JSON.stringify(value, null, 2)).join('\n') +
        '\n' + SERDE_MARKERS.join('\n') + '\n*/\n';
    }
    writeFileSync(join(bin, name), source, { mode: 0o755 });
  }
  assertFixtureClients(env, parent);
  function run(args, { code = 0, input } = {}) {
    const result = spawnSync('/bin/sh', ['-c', 'umask 0002; exec "$@"', 'fixture', ...args],
      { input, cwd: parent, env, encoding: 'utf8', timeout: 90000, killSignal: 'SIGKILL' });
    assert.ifError(result.error);
    assert.equal(result.status, code, result.stdout + result.stderr);
    return result.stdout;
  }
  run([process.execPath, '-e', "for(const name of ['.claude','.codex'])require('node:fs').mkdirSync(process.env.HOME+'/'+name,{recursive:true})"]);
  const cli = (args, code) => run([process.execPath, installer, ...args], { code });
  return { home, root, env, cli, run };
}

function checkPrivate(path, relative = '') {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) {
    assert.equal(relative, 'paused');
    assert.equal(readlinkSync(path), '.paused-tripwire');
    return;
  }
  if (relative.startsWith('engine/') && info.isFile()) return;
  assert.equal(info.mode & 0o077, 0, path);
  if (info.isDirectory()) for (const name of readdirSync(path)) {
    if (!['node_modules', 'npm-cache'].includes(name)) checkPrivate(join(path, name), join(relative, name));
  }
}

// As in the installed-engine checks, supply only the synthetic parent process.
// The real hook reads the generated qualification, source and binding.
function codexTurn({ home, root, run }, id = session) {
  const folder = join(root, 'capture/codex');
  const directory = join(folder, readdirSync(folder).find(name => name.startsWith('core-')));
  const { executable } = json(join(directory, 'binding.json'));
  const path = join(home, '.codex/sessions/2026/12/22', id + '.jsonl');
  const script = `
    import { registerHooks } from 'node:module';
    import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
    import { join, dirname } from 'node:path';
    const [directory, executable, path, id, first, message] = process.argv.slice(1);
    const binaryPath = join(process.env.PATH, 'codex');
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/capture-codex-qualification.mjs')) return next(url, context);
      const original = JSON.stringify(url + '?original');
      return { format: 'module', shortCircuit: true, source: 'export * from ' + original +
        '; import { binaryIdentity } from ' + original + '; const binaryPath = ' + JSON.stringify(binaryPath) +
        '; export const detectRunningHost = async () => ({binaryPath,kind:"cli",identity:await binaryIdentity(binaryPath)});' };
    } });
    const { runBoundCapture } = await import(join(dirname(executable), 'capture-hook.mjs'));
    const fire = event => runBoundCapture({ directory, executable, event,
      payload: { hook_event_name: event, session_id: id, transcript_path: path } }, new AbortController().signal);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, first);
    await fire('UserPromptSubmit');
    appendFileSync(path, message);
    await fire('Stop');`;
  run([process.execPath, '--input-type=module', '-e', script, directory, executable, path, id,
    header({ source: 'cli', cli_version: '0.167.2', id, session_id: id }), item('Synthetic amber ferry.').replace(session, id)]);
  assert.equal(lstatSync(path).mode & 0o777, 0o664);
  return path;
}

test('fresh local setup and both clients under umask 0002', { skip, timeout: 180000 }, t => {
  if (!engineCacheComplete(process.env.CAIRN_SETUP_NPM_CACHE)) return skipMissingEngineCache(t, 'Requires the offline engine cache.');
  const { home, root, cli, run } = fixture(t);
  const folders = ['.claude', '.claude/projects', '.codex', '.codex/sessions'];
  const settings = ['.claude/settings.json', '.codex/hooks.json', '.codex/config.toml'];
  run([process.execPath, '-e', `
    const fs = require('node:fs'), home = process.env.HOME + '/';
    for (const dir of ${JSON.stringify(folders)}) fs.mkdirSync(home + dir, { recursive: true });
    for (const file of ${JSON.stringify(settings)}) fs.writeFileSync(home + file, file.endsWith('.json') ? '{}' : '');
  `]);
  const mode = path => lstatSync(join(home, path)).mode & 0o777;
  for (const path of folders) assert.equal(mode(path), 0o775, path);
  for (const path of settings) assert.equal(mode(path), 0o664, path);
  assert.match(cli(['setup', '--local']), /Local memory is ready on the current local engine/u);
  for (const path of folders) assert.equal(mode(path), 0o775, path);
  checkPrivate(root);
  const claudeSession = randomUUID(), transcript = join(home, '.claude/projects', claudeSession + '.jsonl');
  const hooks = json(join(home, '.claude/settings.json')).hooks;
  function fire(event, id = claudeSession, path = transcript) {
    const input = JSON.stringify({ hook_event_name: event, session_id: id, transcript_path: path, source: 'startup' });
    run(['/bin/sh', '-c', hooks[event][0].hooks[0].command], { input });
  }
  run([process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1],"")', transcript]);
  assert.equal(lstatSync(transcript).mode & 0o777, 0o664);
  fire('SessionStart');
  appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
    timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'Synthetic lapis ferry.' }] } }) + '\n');
  fire('Stop');
  codexTurn({ home, root, run });
  checkPrivate(root);
  const status = () => cli(['status']);
  const active = status();
  assert.match(active, /Local cutover active/u);
  assert.doesNotMatch(active, /may not be saving|changed its format|local capture: off/u);
  for (const name of ['.claude', '.claude/settings.json', '.codex', '.codex/hooks.json', '.codex/config.toml',
    '.claude/projects', '.claude/projects/' + claudeSession + '.jsonl', '.codex/sessions/2026/12/22/' + session + '.jsonl']) {
    const path = join(home, name), mode = lstatSync(path).mode;
    chmodSync(path, 0o777);
    const text = status();
    assert.ok(text.includes('Cairn may not be saving your '), text);
    assert.ok(text.includes('chmod go-w ~/' + name), text);
    assert.doesNotMatch(text, /changed its format/u);
    assert.equal(lstatSync(path).mode & 0o777, 0o777);
    chmodSync(path, mode);
  }
  // A refused root or transcript must also stop the real hook from appending.
  appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
    timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'Do not save.' }] } }) + '\n');
  const other = process.getgroups().find(group => group !== process.getgid());
  for (const path of [join(home, '.claude/projects'), transcript]) {
    const info = lstatSync(path);
    chmodSync(path, 0o777);
    fire('Stop');
    chmodSync(path, info.mode);
    if (other !== undefined) {
      chownSync(path, info.uid, other);
      fire('Stop');
      chownSync(path, info.uid, info.gid);
    }
  }
  const list = () => cli(['raw', 'list']).trim();
  const rows = list().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(row => row.client).sort(), ['claude-code', 'codex']);
  const find = query => {
    const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'read_memory_context', arguments: { query, types: ['memory'], intent: 'current',
        representation: 'representation-v2-dated', semantic: false },
    } }) + '\n';
    const output = run([process.execPath, join(root, 'core-local.mjs')], { input });
    const reply = JSON.parse(JSON.parse(output).result.content[0].text);
    assert.equal(reply.ok, true, output);
    return JSON.stringify(reply.value.items);
  };
  try {
    for (const word of ['lapis', 'amber']) assert.ok(find(word).includes('Synthetic ' + word + ' ferry.'));
  } finally { cli(['daemon', 'stop', '--local']); }
  for (const row of rows) {
    assert.equal(row.messageCount, 1);
    cli(['raw', 'delete', row.id, '--yes']);
  }
  assert.equal(list(), '');
  try {
    for (const word of ['lapis', 'amber']) assert.equal(find(word), '[]');
  } finally { cli(['daemon', 'stop', '--local']); }

  // Local capture uses its own switch. Exercise both saved hooks on new sessions.
  cli(['config', '--local-capture', 'off']);
  const paused = status();
  for (const client of ['Claude Code', 'Codex']) assert.ok(paused.includes(client + ' local capture: off'), paused);
  const id = randomUUID(), path = join(home, '.claude/projects', id + '.jsonl');
  run([process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1],"")', path]);
  fire('SessionStart', id, path);
  appendFileSync(path, readFileSync(transcript));
  fire('Stop', id, path);
  codexTurn({ home, root, run }, randomUUID());
  assert.equal(list(), '');
});

test('the previous engine saves under umask 0002 too, when setup says that saving is on', { skip, timeout: 180000 }, t => {
  if (!engineCacheComplete(process.env.CAIRN_SETUP_NPM_CACHE)) return skipMissingEngineCache(t, 'Requires the offline engine cache.');
  const { home, root, cli, run } = fixture(t);
  const id = randomUUID(), project = join(home, '.claude/projects/-synthetic'), transcript = join(project, id + '.jsonl');
  run([process.execPath, '-e', `const fs = require('node:fs'); fs.mkdirSync(process.argv[1], { recursive: true });
    fs.writeFileSync(process.argv[2], ''); fs.writeFileSync(process.env.HOME + '/.claude/settings.json', '{}');`, project, transcript]);
  assert.deepEqual([project, transcript].map(path => lstatSync(path).mode & 0o777), [0o775, 0o664]);
  const output = cli(['setup', '--local', '--client', 'claude']);
  assert.match(output, /Claude Code local capture: on/u);
  assert.equal(json(join(root, 'installation.json')).migration, undefined);
  const { hooks } = json(join(home, '.claude/settings.json'));
  const fire = event => run(['/bin/sh', '-c', hooks[event][0].hooks[0].command],
    { input: JSON.stringify({ hook_event_name: event, session_id: id, transcript_path: transcript, source: 'startup' }) });
  fire('SessionStart');
  appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
    timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'Synthetic willow ferry.' }] } }) + '\n');
  fire('Stop');
  const db = new DatabaseSync(join(root, 'data/memory.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS saved FROM raw_messages').get().saved, 1); }
  finally { db.close(); }
});

// Setup at a terminal, with the answers in the order of the questions.
function ask({ run }, args, answers, code) {
  const text = run([process.execPath, '--input-type=module', '-e', `
    import { main } from ${JSON.stringify(new URL('../lib/setup.mjs', import.meta.url).href)};
    const answers = ${JSON.stringify(answers)};
    process.exitCode = await main(${JSON.stringify(args)}, { interactive: true,
      prompt: async question => { console.log('? ' + question); return answers.shift() ?? ''; } });`], { code });
  return { text, asked: text.split('\n').filter(line => line.startsWith('? ')).length };
}

test('only the tools that a person chooses are checked, also when Local is chosen at the question', { skip, timeout: 180000 }, t => {
  if (!engineCacheComplete(process.env.CAIRN_SETUP_NPM_CACHE)) return skipMissingEngineCache(t, 'Requires the offline engine cache.');
  const f = fixture(t), settings = join(f.home, '.claude/settings.json'), hooks = join(f.home, '.codex/hooks.json');
  for (const path of [settings, hooks]) writeFileSync(path, '{}');
  chmodSync(settings, 0o666);
  for (const [args, answers, asked] of [[['setup'], ['1', 'y', 'n'], 3], [['setup', '--local'], ['y', 'n'], 2]]) {
    const refused = ask(f, args, answers, 2);
    assert.equal(refused.asked, asked, refused.text);
    assert.ok(refused.text.includes('chmod go-w ~/.claude/settings.json'), refused.text);
    assert.equal(existsSync(join(f.root, 'installation.json')), false);
  }
  chmodSync(settings, 0o664);
  chmodSync(hooks, 0o666);
  const chosen = ask(f, ['setup', '--local'], ['n', 'y'], 2);
  assert.ok(chosen.text.includes('chmod go-w ~/.codex/hooks.json'), chosen.text);
  const declined = ask(f, ['setup', '--local'], ['y', 'n'], 0);
  assert.ok(!declined.text.includes('chmod go-w'), declined.text);
  assert.equal(lstatSync(hooks).mode & 0o777, 0o666);
  assert.deepEqual(Object.keys(json(join(f.root, 'installation.json')).clients).filter(name => json(join(f.root, 'installation.json')).clients[name]), ['claude']);
});

test('fresh setup refuses a named ACL on either client directory, source or settings', { skip }, t => {
  const { home, run } = fixture(t);
  const script = `
    import { spawnSync } from 'node:child_process';
    import { withClientChecks } from ${JSON.stringify(new URL('../lib/client-permissions.mjs', import.meta.url).href)};
    import { main } from ${JSON.stringify(new URL('../lib/setup.mjs', import.meta.url).href)};
    let calls = 0;
    const inspect = (program, args, options) => {
      const result = spawnSync(program, args, options);
      if (args[2] === process.argv[1]) {
        calls++;
        result.stdout = result.stdout.slice(0, 10) + '+' + result.stdout.slice(10);
      }
      return result;
    };
    process.exitCode = await withClientChecks(() => main(['setup', '--local', '--lang', 'en']), inspect);
    if (calls !== 1) throw Error('ACL inspections: ' + calls);`;
  for (const name of ['.claude', '.codex', '.claude/projects', '.codex/sessions', '.claude/settings.json', '.codex/hooks.json']) {
    const path = join(home, name);
    const file = name.endsWith('.json');
    if (file) writeFileSync(path, '{}');
    else mkdirSync(path, { recursive: true });
    chmodSync(path, file ? 0o664 : 0o775);
    const text = run([process.execPath, '--input-type=module', '-e', script, path], { code: 2 });
    assert.ok(text.includes('Other accounts on this computer could change ~/' + name), text);
    assert.ok(text.includes('chmod go-w ~/' + name), text);
    assert.equal(lstatSync(path).mode & 0o777, file ? 0o664 : 0o775);
  }
});

test('Codex cloud setup, status and pause with a private group and synthetic authorization', { skip }, t => {
  const { home, env, run, cli } = fixture(t);
  const directory = join(home, '.codex'), cairn = join(directory, 'cairn');
  chmodSync(join(env.PATH, 'codex'), 0o775);
  const script = `
    import { main } from ${JSON.stringify(new URL('../lib/setup.mjs', import.meta.url).href)};
    globalThis.fetch = () => { throw Error('offline'); };
    process.exitCode = await main(['setup', '--cloud', '--client', 'codex', '--endpoint', 'https://synthetic.invalid'], {
      interactive: true, prompt: async () => '', pairingConsent: 'standalone', hostsStopped: true,
      authOptions: { authorization: { authorize: async (_, { save }) => {
        await save({ api_token: 'synthetic' });
        return { reported: true };
      } } },
    });`;
  const result = run([process.execPath, '--input-type=module', '-e', script]);
  assert.doesNotMatch(result, /changed its format/u);
  const installation = json(join(cairn, 'installation.json'));
  assert.equal(installation.enabled, true);
  assert.equal(lstatSync(directory).mode & 0o777, 0o775);
  checkPrivate(cairn);
  checkPrivate(installation.root);
  const turn = text => JSON.parse(run([process.execPath, '--input-type=module', '-e', `
    import { Readable } from 'node:stream';
    import { join, dirname } from 'node:path';
    import { mkdirSync, appendFileSync, existsSync, writeFileSync } from 'node:fs';
    const [runtime, config, id, start, message] = process.argv.slice(1);
    const { runInstalled } = await import(join(runtime, 'integrations/codex/installed.mjs'));
    const { resolveCLI } = await import(join(runtime, 'integrations/codex/qualification.mjs'));
    const saved = [], path = join(process.env.HOME, '.codex/sessions', id + '.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) writeFileSync(path, start);
    globalThis.fetch = async (url, options) => {
      if (url.endsWith('/pause-state')) return Response.json({ paused: false, generation: 0, enforced: true });
      if (url.endsWith('/recall')) return Response.json({ memories: [] });
      if (!url.endsWith('/capture') || options.body.includes(path)) throw Error('unexpected request');
      saved.push(...JSON.parse(options.body).messages.map(row => row.content));
      return Response.json({ duplicate: false, memoryCount: 1 });
    };
    let task;
    const hook = (event, input = { hook_event_name: event, session_id: id, transcript_path: path, cwd: process.cwd(), prompt: 'Hello' }) =>
      runInstalled(config, event, Readable.from([Buffer.from(JSON.stringify(input))]), {
        signal: AbortSignal.timeout(30000), detectHost: () => resolveCLI(), launchProbe: async () => {},
        launch: async (_, config, content) => { task = JSON.parse(content); },
      });
    await hook('UserPromptSubmit');
    appendFileSync(path, message);
    await hook('Stop');
    if (task) await hook('worker', task);
    console.log(JSON.stringify(saved));`, installation.runtime, join(cairn, 'installation.json'), session,
    header({ source: 'cli', cli_version: '0.167.2' }), item(text, text)]));
  assert.deepEqual(turn('Synthetic harbor.'), ['Synthetic harbor.']);
  checkPrivate(cairn);
  checkPrivate(installation.root);
  assert.doesNotMatch(cli(['status', '--client', 'codex']), /changed its format|may not be saving/u);
  assert.match(cli(['pause', '--client', 'codex']), /paused/iu);
  assert.deepEqual(turn('While paused.'), []);
  const hooks = join(directory, 'hooks.json');
  chmodSync(hooks, 0o777);
  assert.match(cli(['status', '--client', 'codex']), /chmod go-w ~\/.codex\/hooks.json/u);
});

test('local and hosted setup give the exact command without changing client paths', { skip }, t => {
  const { home, cli } = fixture(t);
  for (const [mode, client, name, lang] of [
    ['--local', 'claude', '.claude', 'en'], ['--local', 'claude', '.claude/settings.json', 'zh'],
    ['--cloud', 'codex', '.codex', 'zh'], ['--cloud', 'codex', '.codex/config.toml', 'en'],
    ['--cloud', 'codex', '.codex/hooks.json', 'en'],
  ]) {
    const path = join(home, name);
    if (name.includes('/')) writeFileSync(path, '');
    chmodSync(path, 0o777);
    const text = cli(['setup', mode, '--client', client, '--lang', lang], 2);
    assert.ok(text.includes('chmod go-w ~/' + name), text);
    assert.ok(text.includes(lang === 'zh' ? '這台電腦上的其他帳號可能會更改' : 'Other accounts on this computer could change'), text);
    assert.doesNotMatch(text, /changed its format/u);
    assert.equal(lstatSync(path).mode & 0o777, 0o777);
    chmodSync(path, name.includes('/') ? 0o664 : 0o775);
  }
});
