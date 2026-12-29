import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';
import { confirm, installer, launch, linux, operator, prepare, readJSON, setup } from './local-cutover-fix-support.mjs';

const off = ['config', '--local-capture', 'off'], on = ['config', '--local-capture', 'on'];
const disable = [...setup, '--no-capture'], enable = [...setup, '--capture'];
const detach = ['uninstall', '--local', '--yes'];
const scope = client => ['--client', client];
const settings = f => join(f.root, 'capture-settings.json');
const home = (f, client) => join(f.root, 'capture', client);
const native = (f, client) => join(f.home, client === 'claude' ? '.claude/settings.json' : '.codex/hooks.json');
const legacy = (f, client) => join(home(f, client), 'installation.json');
const bindings = (f, client) => readdirSync(home(f, client)).filter(name => name.startsWith('core-'))
  .map(name => join(home(f, client), name, 'binding.json'));
const previous = [...setup, ...scope('claude')];
const run = (f, args, preload) => launch(f, installer, [...args, '--lang', 'en'], { preload });
const source = (f, text) => {
  const path = join(f.parent, randomUUID() + '.mjs');
  writeFileSync(path, text);
  return path;
};
function fixture(t, { both = false } = {}) {
  const cache = process.env.CAIRN_SETUP_NPM_CACHE;
  if (!engineCacheComplete(cache)) return skipMissingEngineCache(t, 'Fresh cutover requires the offline engine cache.');
  const { path: parent } = createTestWorkspace(t, { prefix: 'fresh-local-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin'), root = join(home, '.cairn-memory');
  for (const path of [home, bin]) mkdirSync(path, { mode: 0o700 });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), TMPDIR: parent, PATH: bin, LANG: 'C.UTF-8',
    CAIRN_SETUP_NPM_CACHE: cache, CAIRN_SETUP_NPM_OFFLINE: '1' };
  for (const name of both ? ['claude', 'codex'] : ['claude']) {
    const state = join(parent, name + '.json');
    const formatEvidence = fileURLToPath(new URL('../../../integrations/codex/test/fixtures/', import.meta.url));
    writeFileSync(state, JSON.stringify(name === 'claude' ? {} : { version: '0.162.0', formatEvidence }));
    let source = '#!' + process.execPath + '\n' + fixtureBinaryGuard(parent) +
      'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
      readFileSync(new URL('./fake-' + name + '.mjs', import.meta.url), 'utf8');
    if (name === 'codex') {
      const evidence = readJSON(join(formatEvidence, 'binary-0.162.0/format.json'));
      source += '\n/*\n' + Object.values(evidence.hooks).map(value => JSON.stringify(value, null, 2)).join('\n') +
        '\n' + SERDE_MARKERS.join('\n') + '\n*/\n';
    }
    writeFileSync(join(bin, name), source, { mode: 0o700 });
  }
  assertFixtureClients(env, parent);
  return { home, root, parent, bin, env, inspection: { fallbackParent: parent, managedPaths: [] } };
}

function stopped(f, client) {
  const files = existsSync(home(f, client)) ? bindings(f, client) : [];
  for (const path of files) assert.equal(readJSON(path).phase, 'staged');
  if (existsSync(legacy(f, client))) assert.equal(readJSON(legacy(f, client)).phase, 'disabled');
  if (existsSync(native(f, client))) assert.doesNotMatch(readFileSync(native(f, client), 'utf8'), /capture-cli|local-setup-cli/u);
}

function afterWrite(f, point, kill) {
  const marker = join(f.parent, 'fault');
  const preload = source(f, `
    import fs from 'node:fs/promises';
    import cp from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const point = ${JSON.stringify(point)}, { rename } = fs, { spawn } = cp;
    const stop = () => {
      writeFileSync(${JSON.stringify(marker)}, point);
      if (${kill}) process.kill(process.env.TEST_PARENT ? Number(process.env.TEST_PARENT) : process.pid, 'SIGKILL');
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    };
    fs.rename = async (a, b) => {
      const result = await rename(a, b);
      if (b === point) stop();
      return result;
    };
    cp.spawn = (node, args, options) => {
      if (!args.includes('disable')) return spawn(node, args, options);
      if (point === 'before disable') stop();
      const child = spawn(node, ['--import', import.meta.url, ...args], {
        ...options, env: { ...options.env, TEST_PARENT: String(process.pid) },
      });
      if (point === 'after disable') child.prependListener('close', stop);
      return child;
    };
    syncBuiltinESMExports();`);
  return { marker, preload };
}

function removeStale(f) {
  const path = join(f.root, '.setup.lock');
  const first = run(f, setup);
  assert.equal(first.status, 2, first.stdout);
  assert.ok(first.stdout.includes('rm -- ') && first.stdout.includes(path), first.stdout);
  unlinkSync(path);
}

for (const current of [true, false]) for (const kill of [false, true]) {
  const cases = current ? ['choice', 'claude binding', 'codex binding', 'claude hooks', 'codex hooks'] :
    ['choice', 'disabling', 'before disable', 'claude hooks', 'codex hooks', 'after disable'];
  for (const stage of cases) test(['interrupt', current ? 'current' : 'previous', stage, kill ? 'kill' : 'full'].join(' '), linux, t => {
    const f = fixture(t, { both: current || stage === 'codex hooks' });
    if (!f) return;
    operator(f, current ? setup : previous);
    if (!current && stage === 'codex hooks') operator(f, [...setup, ...scope('codex')]);
    const client = stage.split(' ')[0];
    const point = stage === 'choice' ? settings(f) : stage === 'disabling' ? legacy(f, 'claude') :
      stage.endsWith('binding') ? bindings(f, client)[0] : stage.endsWith('hooks') ? native(f, client) : stage;
    const { marker, preload } = afterWrite(f, point, kill);
    const result = run(f, off, preload);
    assert.ok(existsSync(marker), result.stdout + result.stderr);
    if (kill) assert.equal(result.signal, 'SIGKILL');
    else assert.notEqual(result.status, 0);
    const { clients } = readJSON(settings(f));
    for (const tool of ['claude', 'codex']) assert.equal(clients[tool].enabled, false);
    if (existsSync(join(f.root, '.setup.lock'))) removeStale(f);
    const retry = run(f, setup);
    assert.ok([0, 2].includes(retry.status), retry.stdout);
    if (!retry.status) for (const name of ['claude', 'codex']) stopped(f, name);
  });
}

for (const name of ['installation.json', 'capture-settings.json']) for (const args of [off, disable]) {
  test(`a damaged ${name} is refused with the way out: ${args[0]}`, linux, t => {
    const f = fixture(t);
    if (!f) return;
    operator(f, previous);
    writeFileSync(join(f.root, name), '{broken');
    const files = [join(f.root, 'installation.json'), settings(f), legacy(f, 'claude'), native(f, 'claude')];
    const before = files.map(path => readFileSync(path));
    const result = run(f, args);
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stdout, /uninstall --local --purge-config/u);
    assert.doesNotMatch(result.stdout, /Run this again/u);
    assert.deepEqual(files.map(path => readFileSync(path)), before);
  });
}

for (const args of [off, disable, setup]) test(`a record that lost its upgrade is refused and nothing changes: ${args.join(' ')}`, linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, previous);
  const record = join(f.root, 'installation.json');
  writeFileSync(record, JSON.stringify({ ...readJSON(record), version: 'cairn-local-installation-v2' }) + '\n');
  const files = [record, settings(f), legacy(f, 'claude'), native(f, 'claude')], before = files.map(path => readFileSync(path));
  const result = run(f, args);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stdout, /cannot be read safely/u);
  assert.doesNotMatch(result.stdout, /Run this again|capture: off/u);
  assert.deepEqual(files.map(path => readFileSync(path)), before);
});

test('a failed decision write changes neither tool', linux, t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, setup);
  const snapshot = () => [settings(f), ...['claude', 'codex'].flatMap(client =>
    [legacy(f, client), native(f, client), ...bindings(f, client)])].map(path => readFileSync(path));
  const before = snapshot();
  const result = run(f, disable, source(f, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = (a, b) => {
      if (b === ${JSON.stringify(settings(f))}) throw Object.assign(new Error(), { code: 'ENOSPC' });
      return rename(a, b);
    };
    syncBuiltinESMExports();`));
  assert.equal(result.status, 2);
  assert.match(result.stdout, /Your choice could not be saved/u);
  assert.deepEqual(snapshot(), before);
});

for (const args of [enable, setup, on, prepare, confirm]) {
  for (const n of args === setup || args === enable ? [1, 2, 3] : [1]) {
    test('off before lock ' + n + ' of ' + args.join(' '), linux, t => {
      const f = fixture(t);
      if (!f) return;
      if (args === enable) operator(f, disable);
      if (args !== enable && args !== setup) operator(f, previous);
      if (args === on) operator(f, off);
      if (args === confirm) operator(f, prepare);
      const marker = join(f.parent, 'inner');
      const result = run(f, args, source(f, `
        import fs from 'node:fs/promises';
        import { spawnSync } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const open = fs.open;
        let locks = 0;
        fs.open = (path, flags, ...rest) => {
          if (path === ${JSON.stringify(join(f.root, '.setup.lock'))} && flags === 'wx' && ++locks === ${n}) {
            const r = spawnSync(process.execPath, ${JSON.stringify([installer, ...off, '--lang', 'en'])});
            writeFileSync(${JSON.stringify(marker)}, String(r.status));
          }
          return open(path, flags, ...rest);
        };
        syncBuiltinESMExports();`));
      assert.equal(readFileSync(marker, 'utf8'), args === confirm || n === 3 ? '2' : '0');
      if (args === enable || args === on) assert.equal(result.status, 2, result.stdout);
      if (args === confirm) assert.equal(result.status, 0, result.stdout);
      if (args === prepare && !result.status) operator(f, confirm);
      assert.equal(readJSON(settings(f)).clients.claude.enabled, false);
      stopped(f, 'claude');
    });
  }
}

test('a first opt-out covers a later tool and the printed command enables both', linux, t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  const tool = join(f.bin, 'codex');
  renameSync(tool, tool + '.away');
  operator(f, disable);
  const receipt = readJSON(settings(f)).clients.codex;
  assert.ok(receipt.engineId && receipt.node);
  assert.equal(receipt.enabled, false);
  assert.equal(existsSync(home(f, 'codex')), false);
  renameSync(tool + '.away', tool);
  const message = operator(f, setup);
  assert.match(message, /npx @cairn-ink\/memory setup --local --capture/u);
  for (const name of ['claude', 'codex']) stopped(f, name);
  operator(f, enable);
  for (const name of ['claude', 'codex']) assert.equal(readJSON(bindings(f, name)[0]).phase, 'armed');
});

test('abort resumes its own disabling record without reactivating the tool', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, previous);
  operator(f, prepare);
  assert.equal(run(f, off).status, 2);
  const abort = ['local-cutover', '--abort'];
  const fault = afterWrite(f, legacy(f, 'claude'), true);
  assert.equal(run(f, abort, fault.preload).signal, 'SIGKILL');
  assert.equal(readJSON(legacy(f, 'claude')).phase, 'disabling');
  removeStale(f);
  operator(f, abort);
  stopped(f, 'claude');
});

test('a tool added after the upgrade has no generation to enable', linux, t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, previous);
  operator(f, prepare);
  operator(f, confirm);
  operator(f, [...off, ...scope('claude')]);
  const message = operator(f, [...setup, ...scope('codex')]);
  assert.match(message, /This version cannot turn on saving for Codex/u);
  assert.doesNotMatch(message, /--capture|--local-capture on/u);
  stopped(f, 'codex');
  const result = run(f, [...enable, ...scope('claude')]);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stdout, /cannot be turned back on/u);
  stopped(f, 'claude');
});

test('pending uninstall cannot bypass a turn-off', linux, t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, disable);
  operator(f, enable);
  const fault = afterWrite(f, join(f.root, 'installation.json'), false);
  assert.equal(run(f, [...detach, ...scope('codex')], fault.preload).status, 2);
  assert.equal(readJSON(join(f.root, 'installation.json')).state, 'uninstalling');
  for (const args of [[...disable, ...scope('claude')], disable]) {
    const r = run(f, args);
    assert.equal(r.status, 2, r.stdout);
    assert.ok(r.stdout.trim().endsWith('Conversation saving is off. The rest of setup did not finish.'), r.stdout);
    stopped(f, 'claude');
  }
  stopped(f, 'codex');
});

test('detached peer does not delay a recorded stop or restart by itself', linux, t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, setup);
  operator(f, [...detach, ...scope('codex')]);
  assert.equal(run(f, [...disable, ...scope('claude')], afterWrite(f, settings(f), true).preload).signal, 'SIGKILL');
  removeStale(f);
  const message = operator(f, setup);
  stopped(f, 'claude');
  stopped(f, 'codex');
  assert.equal(readJSON(settings(f)).clients.codex.retry, true);
  assert.match(message, /npx @cairn-ink\/memory setup --local --capture/u);
  const r = run(f, enable);
  assert.equal(readJSON(bindings(f, 'codex')[0]).phase, 'armed', r.stdout);
  stopped(f, 'claude');
});

test('a new previous-engine tool waits for its printed command', linux, t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  operator(f, previous);
  operator(f, [...off, ...scope('claude')]);
  const message = operator(f, [...setup, ...scope('codex')]);
  stopped(f, 'codex');
  const command = [...on, ...scope('codex')];
  assert.ok(message.includes('npx @cairn-ink/memory ' + command.join(' ')), message);
  operator(f, command);
  assert.equal(readJSON(legacy(f, 'codex')).phase, 'active');
  stopped(f, 'claude');
});

test('turning saving on for everything leaves a tool that was never there waiting', linux, t => {
  const f = fixture(t, { both: true });
  if (!f) return;
  const tool = join(f.bin, 'codex');
  renameSync(tool, tool + '.away');
  const choice = client => {
    const { enabled, retry = false, decision } = readJSON(settings(f)).clients[client];
    return { enabled, retry, decision };
  };
  operator(f, previous);
  operator(f, off);
  const turnedOff = choice('codex');
  assert.equal(turnedOff.enabled, false);
  // Naming one tool does not answer for the other.
  operator(f, [...on, ...scope('claude')]);
  assert.equal(choice('claude').enabled, true);
  assert.deepEqual(choice('codex'), turnedOff);
  operator(f, on);
  const waiting = choice('codex');
  assert.deepEqual([waiting.enabled, waiting.retry], [true, true]);
  assert.notEqual(waiting.decision, turnedOff.decision);
  assert.deepEqual([choice('claude').enabled, choice('claude').retry], [true, false]);
  assert.equal(existsSync(home(f, 'codex')), false);
  // Nobody is opted out any more, so a reinstall saves again.
  operator(f, detach);
  stopped(f, 'claude');
  operator(f, previous);
  assert.equal(readJSON(legacy(f, 'claude')).phase, 'active');
  // The tool that arrives later still waits for its own request.
  renameSync(tool + '.away', tool);
  const message = operator(f, [...setup, ...scope('codex')]);
  stopped(f, 'codex');
  assert.deepEqual(choice('codex'), waiting);
  const command = [...on, ...scope('codex')];
  assert.ok(message.includes('npx @cairn-ink/memory ' + command.join(' ')), message);
  assert.equal(readJSON(legacy(f, 'claude')).phase, 'active');
  operator(f, command);
  assert.equal(readJSON(legacy(f, 'codex')).phase, 'active');
});

function conversation(f) {
  const id = randomUUID();
  const transcript = join(f.home, '.claude', 'projects', id + '.jsonl');
  const payload = (event, source) => ({ session_id: id, transcript_path: transcript, hook_event_name: event, source });
  const command = event => readJSON(native(f, 'claude')).hooks?.[event]?.[0]?.hooks[0].command;
  const fire = (event, source, saved = command(event)) => {
    if (!saved) return;
    const result = spawnSync('/bin/sh', ['-c', saved], { cwd: f.parent, env: { ...f.env, PATH: f.bin + ':/usr/bin:/bin' },
      input: JSON.stringify(payload(event, source)), timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, String(result.stderr));
  };
  let time = Date.now() - 7200000;
  const say = text => appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
    timestamp: new Date(time += 60000).toISOString(), message: { content: [{ type: 'text', text }] } }) + '\n', { mode: 0o600 });
  return { transcript, fire, command, say, payload,
    start(missing = false) {
      if (!missing) writeFileSync(transcript, '', { mode: 0o600 });
      fire('SessionStart', 'startup');
    },
    turn(text) { say(text); fire('Stop'); fire('Stop'); },
  };
}

function stored(f, excluded = []) {
  const descriptor = readJSON(join(f.root, 'installation.json'));
  const file = descriptor.migration ? readJSON(bindings(f, 'claude')[0]).database : descriptor.database.path;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) {
      if (!excluded.length) break;
      const query = db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"');
      query.setReadBigInts(true);
      for (const row of query.iterate()) for (const value of Object.values(row)) {
        if (typeof value === 'string' || value instanceof Uint8Array) {
          for (const text of excluded) assert.ok(!Buffer.from(value).includes(text), name + ' contains ' + text);
        }
      }
    }
    return descriptor.migration
      ? db.prepare('SELECT content FROM cairn_raw_messages ORDER BY occurred_at_ms').all().map(r => JSON.parse(r.content))
      : db.prepare('SELECT CAST(sealed AS TEXT) AS body FROM raw_parts JOIN raw_messages USING(conversation_id,message_id) WHERE saved=1 ORDER BY ordinal').all().map(r => r.body);
  } finally { db.close(); }
}

for (const [name, current, stop, resume] of [
  ['reinstall', true, detach, setup], ['request', true, [...detach, ...scope('claude')], enable],
  ['previous reinstall', false, detach, previous], ['previous config', false, off, on], ['previous request', false, disable, enable],
]) test('resume without reading skipped text: ' + name, linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, current ? setup : previous);
  const open = conversation(f), late = conversation(f), reopened = conversation(f);
  open.start();
  open.turn('earlier turn');
  assert.deepEqual(stored(f), ['earlier turn']);
  late.start(true);
  reopened.start();
  operator(f, stop);
  const hidden = ['quiet open', 'quiet missing', 'quiet resumed'];
  const sessions = [open, late, reopened];
  sessions.forEach((session, i) => session.say(hidden[i]));
  operator(f, resume);
  open.fire('Stop');
  late.fire('Stop');
  assert.deepEqual(stored(f, hidden), ['earlier turn']);
  for (const [i, session] of sessions.entries()) {
    session.fire('SessionStart', 'resume');
    session.turn('first after ' + i);
    session.turn('second after ' + i);
    const rows = stored(f, hidden);
    assert.deepEqual(rows.filter(text => text.endsWith('after ' + i)), ['first after ' + i, 'second after ' + i]);
    assert.equal(rows.filter(text => text === 'earlier turn').length, 1);
  }
});

test('a branched conversation skips text typed while the current engine was removed', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const original = conversation(f), branch = conversation(f);
  original.start();
  original.turn('earlier turn');
  operator(f, detach);
  original.say('quiet before the branch');
  operator(f, setup);
  // The client writes the new file, with every earlier message, after SessionStart.
  branch.fire('SessionStart', 'fork');
  copyFileSync(original.transcript, branch.transcript);
  branch.turn('first branch turn');
  branch.turn('second branch turn');
  const rows = stored(f, ['quiet before the branch']);
  assert.ok(rows.includes('second branch turn'), JSON.stringify(rows));
  assert.equal(rows.filter(text => text === 'earlier turn').length, 1);
});

for (const stage of ['binding', 'hooks']) test('an engine change keeps every turn when killed after the ' + stage + ' write', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const c = conversation(f);
  c.start();
  c.turn('before the change');
  // A damaged engine is replaced under a new name. The hook command and the binding both change.
  const engines = join(f.root, 'engine'), before = c.command('Stop');
  const modules = join(engines, readdirSync(engines).find(name => name.startsWith('core-local-v1-')), 'app/node_modules');
  appendFileSync(join(modules, readdirSync(modules, { recursive: true }).find(name => name.endsWith('LICENSE'))), '\nchanged\n');
  const { marker, preload } = afterWrite(f, stage === 'hooks' ? native(f, 'claude') : bindings(f, 'claude')[0], true);
  const result = run(f, setup, preload);
  assert.equal(result.signal, 'SIGKILL', result.stdout + result.stderr);
  assert.ok(existsSync(marker));
  c.turn('during the change');
  removeStale(f);
  operator(f, setup);
  assert.notEqual(c.command('Stop'), before);
  assert.equal(readJSON(bindings(f, 'claude')[0]).phase, 'armed');
  c.turn('after the change');
  assert.deepEqual(stored(f), ['before the change', 'during the change', 'after the change']);
});

for (const [name, first, next] of [['setup', disable, setup], ['config', off, setup], ['repeated', off, disable]]) {
  test('a choice made after a purge does not block setup: ' + name, linux, t => {
    const f = fixture(t);
    if (!f) return;
    operator(f, setup);
    operator(f, [...detach, '--purge-config']);
    for (const args of [first, next, setup]) operator(f, args);
    assert.equal(readJSON(settings(f)).clients.claude.enabled, false);
    stopped(f, 'claude');
    operator(f, enable);
    const c = conversation(f);
    c.start();
    c.turn('after the request');
    assert.deepEqual(stored(f), ['after the request']);
  });
}

for (const current of [true, false]) test('live repair and deletion on ' + (current ? 'current' : 'previous') + ' engine', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, current ? setup : previous);
  const c = conversation(f);
  c.start();
  c.turn('first');
  c.say('pending');
  operator(f, current ? setup : previous);
  c.fire('Stop');
  assert.deepEqual(stored(f), ['first', 'pending']);
  const list = operator(f, ['raw', 'list', ...scope('claude')]).split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  operator(f, ['raw', 'delete', list.find(row => row.id).id, '--yes']);
  operator(f, detach);
  operator(f, current ? setup : previous);
  c.fire('SessionStart', 'resume');
  c.turn('forgotten continuation');
  assert.deepEqual(stored(f), []);
});

for (const problem of ['missing', 'broken', 'busy']) test('previous hook after disable with engine ' + problem, linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, previous);
  const c = conversation(f);
  c.start();
  c.turn('before');
  const hook = c.command('Stop');
  const record = readJSON(legacy(f, 'claude'));
  const file = join(record.runtimeRoot, 'integrations/client/raw/local-setup-cli.mjs');
  const original = readFileSync(file);
  const db = problem === 'busy' && new DatabaseSync(record.request.databasePath);
  if (db) db.exec('BEGIN IMMEDIATE');
  if (problem === 'missing') renameSync(file, file + '.bak');
  if (problem === 'broken') writeFileSync(file, 'throw new Error();');
  try {
    const r = run(f, off);
    assert.equal(r.status, 2, r.stdout);
    assert.doesNotMatch(r.stdout, /--purge-config/u);
    assert.equal(readJSON(legacy(f, 'claude')).phase, 'disabling');
  } finally {
    if (db) db.close();
    else writeFileSync(file, original);
  }
  c.say('private after stop');
  c.fire('Stop', undefined, hook);
  assert.deepEqual(stored(f, ['private after stop']), ['before']);
});

for (const timeout of [false, true]) test('record while saving and ' + (timeout ? 'time out' : 'wait'), linux, async t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const c = conversation(f);
  c.start();
  for (const text of ['admitted', 'remaining two', 'remaining three']) c.say(text);
  const path = bindings(f, 'claude')[0];
  const { executable } = readJSON(path);
  const { runBoundCapture } = await import(join(executable, '../capture-hook.mjs'));
  const { withWriteObserver } = await import(join(executable, '../../../integrations/client/private-state.mjs'));
  let finished;
  await withWriteObserver(async ({ path }) => {
    if (!path.endsWith('/used')) return;
    const child = spawn(process.execPath, [installer, ...off, '--lang', 'en'], { cwd: f.parent, env: f.env });
    let output = '';
    child.stdout.on('data', bytes => { output += bytes; });
    finished = new Promise(resolve => child.once('close', code => resolve({ code, output })));
    for (let i = 0; i < 100 && readJSON(settings(f)).clients.claude.enabled; i++) await delay(30);
    assert.equal(readJSON(settings(f)).clients.claude.enabled, false);
    if (timeout) await finished;
    else await delay(2500);
    assert.equal(readJSON(bindings(f, 'claude')[0]).phase, 'armed');
  }, () => runBoundCapture({ directory: join(path, '..'), executable, event: 'Stop', payload: c.payload('Stop') }, new AbortController().signal));
  const { code, output } = await finished;
  assert.equal(code, timeout ? 2 : 0, output);
  assert.equal(output.split('Waiting for Claude Code').length, 2, output);
  assert.equal(readJSON(settings(f)).clients.claude.enabled, false);
  assert.deepEqual(stored(f), ['admitted']);
});

test('setup replaces a missing previous engine to finish disabling it', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, previous);
  const { engine } = readJSON(join(f.root, 'installation.json'));
  const directory = join(f.root, 'engine', engine.id);
  renameSync(directory, join(f.parent, 'away'));
  const output = operator(f, disable);
  assert.equal(output.match(/Claude Code local capture: off/gu)?.length, 1, output);
  assert.ok(existsSync(directory));
  stopped(f, 'claude');
});

test('a failed one-tool uninstall leaves a working way to stop capture', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, disable);
  operator(f, enable);
  const path = native(f, 'claude'), bytes = readFileSync(path);
  writeFileSync(path, '{');
  assert.equal(run(f, detach).status, 2);
  writeFileSync(path, bytes);
  const result = run(f, disable);
  assert.equal(result.status, 2);
  assert.ok(result.stdout.trim().endsWith('Conversation saving is off. The rest of setup did not finish.'), result.stdout);
  stopped(f, 'claude');
});

test('a missing journal does not leave an armed generation', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const { migration } = readJSON(join(f.root, 'installation.json'));
  const journal = join(f.root, '.cutover-' + migration.cutover.id, 'capture-claude.json');
  renameSync(journal, join(f.parent, 'away'));
  const result = run(f, off);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stdout, /Your choice is\s+saved/u);
  assert.equal(readJSON(settings(f)).clients.claude.enabled, false);
  assert.equal(readJSON(bindings(f, 'claude')[0]).phase, 'staged');
});

test('activation finishes a recorded stop before taking its snapshot', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, previous);
  const fault = afterWrite(f, settings(f), true);
  assert.equal(run(f, off, fault.preload).signal, 'SIGKILL');
  assert.equal(readJSON(legacy(f, 'claude')).phase, 'active');
  removeStale(f);
  operator(f, prepare);
  const { migration } = readJSON(join(f.root, 'installation.json'));
  assert.equal(existsSync(join(f.root, '.cutover-' + migration.cutover.id, 'claude.json')), false);
  stopped(f, 'claude');
  operator(f, confirm);
  stopped(f, 'claude');
});

test('a started upgrade remembers off and finishes without arming', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, previous);
  operator(f, prepare);
  const interrupted = run(f, confirm, source(f, `
    import fs from 'node:fs/promises';
    import { readFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      const result = await rename(from, to);
      if (to.endsWith('/activation.json') && JSON.parse(readFileSync(to)).phase === 'sealed') process.kill(process.pid, 'SIGKILL');
      return result;
    };
    syncBuiltinESMExports();`));
  assert.equal(interrupted.signal, 'SIGKILL', interrupted.stdout);
  const lock = join(f.root, '.setup.lock');
  const stale = run(f, off);
  assert.equal(stale.status, 2);
  assert.ok(stale.stdout.includes('rm -- ') && stale.stdout.includes(lock), stale.stdout);
  unlinkSync(lock);
  for (const [lang, args] of [['en', disable], ['zh', off]]) {
    const result = launch(f, installer, [...args, '--lang', lang]);
    assert.equal(result.status, 2);
    assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('npx ')),
      [confirm, off].map(command => 'npx @cairn-ink/memory ' + command.join(' ')));
    assert.equal(readJSON(settings(f)).clients.claude.enabled, false);
  }
  operator(f, confirm);
  stopped(f, 'claude');
  operator(f, off);
  stopped(f, 'claude');
});

test('status never says off while the hook of an earlier installer can still save', linux, t => {
  const f = fixture(t);
  if (!f) return;
  operator(f, setup);
  const choice = readJSON(settings(f)), path = bindings(f, 'claude')[0], binding = readJSON(path);
  const status = () => operator(f, ['status']).replace(/\s+/gu, ' ');
  choice.clients.claude.enabled = false;
  writeFileSync(settings(f), JSON.stringify(choice) + '\n');
  // This engine reads the choice, so nothing is saved.
  assert.match(status(), /Claude Code local capture: off/u);
  // The engine of an earlier installer does not.
  const executable = binding.executable.replace(/core-local-v1-[^/]+/u, 'core-local-v1-' + '0'.repeat(64));
  assert.notEqual(executable, binding.executable);
  writeFileSync(path, JSON.stringify({ ...binding, executable }) + '\n');
  assert.match(status(), /Claude Code local capture: turning off was interrupted; run `npx @cairn-ink\/memory config --local-capture off` again/u);
  assert.doesNotMatch(status(), /Claude Code local capture: off/u);
  writeFileSync(settings(f), '{broken');
  assert.doesNotMatch(status(), /saving is off|capture: off/u);
  writeFileSync(path, JSON.stringify(binding) + '\n');
  assert.match(status(), /Conversation saving is off for Claude Code because Cairn cannot read/u);
  writeFileSync(settings(f), JSON.stringify(choice) + '\n');
  writeFileSync(path, JSON.stringify({ ...binding, executable: binding.executable.replace(/(core-local-v1-[^/]+)/u, '$1-r2') }) + '\n');
  assert.match(status(), /Claude Code local capture: off/u);
});
