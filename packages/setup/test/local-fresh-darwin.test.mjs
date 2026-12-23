import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { installedCutoverState } from '../lib/local-cutover-command.mjs';
import { readDescriptor, vectorArguments } from '../lib/local-descriptor.mjs';
import { readBundledCoreLocal } from '../lib/local-engine.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';
import { fixtureBinaryGuard } from './fixture-clients.mjs';
import { claude, installer, launch, operator, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

async function firstInstall(t) {
  const cache = process.env.CAIRN_SETUP_NPM_CACHE;
  if (!engineCacheComplete(cache)) return skipMissingEngineCache(t, 'Fresh cutover requires the offline engine cache.');
  const { path: parent } = createTestWorkspace(t, { prefix: 'fresh-local-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin'), root = join(home, '.cairn-memory');
  for (const path of [home, bin]) mkdirSync(path, { mode: 0o700 });
  // Even offline npm writes logs. Keep them out of the shared cache.
  const localCache = join(parent, 'npm-cache');
  cpSync(join(cache, '_cacache'), join(localCache, '_cacache'), { recursive: true });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), TMPDIR: parent, PATH: bin, LANG: 'C.UTF-8',
    CAIRN_SETUP_NPM_CACHE: localCache, CAIRN_SETUP_NPM_OFFLINE: '1' };
  const state = join(parent, 'claude.json');
  writeFileSync(state, '{}');
  writeFileSync(join(bin, 'claude'), '#!' + process.execPath + '\n' + fixtureBinaryGuard(parent) +
    'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
    readFileSync(new URL('./fake-claude.mjs', import.meta.url), 'utf8'), { mode: 0o700 });
  const f = { parent, home, root, env };
  const entry = process.env.CAIRN_SETUP_TEST_PACKAGE ? join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'bin/memory.mjs') : installer;

  async function install() {
    const output = operator(f, setup, { entry });
    assert.match(output, /Claude Code local capture: on \(on\)/u);
    const descriptor = await readDescriptor(root, { allowV2: true });
    assert.equal(descriptor.version, 'cairn-local-installation-v2');
    assert.equal(descriptor.state, 'installed');
    assert.equal(descriptor.engine.id, descriptor.migration.targetEngineId);
    assert.equal(descriptor.engine.id, (await readBundledCoreLocal()).engineId);
    const active = await installedCutoverState(root, descriptor);
    assert.equal(active.state, 'active');
    assert.equal(readFileSync(active.cutover.sourcePath, 'utf8'), 'Cairn local store migrated. This path is retired.\n');
    const { type, command, args } = claude(f);
    const vector = descriptor.clients.claude.vector;
    assert.equal(type, 'stdio');
    assert.equal(realpathSync(command), realpathSync(vector.node));
    const canonical = ([server, flag, database, ...rest]) => [realpathSync(server), flag, realpathSync(database), ...rest];
    assert.deepEqual(canonical(args), canonical(vectorArguments(root, vector)));
    assert.equal(realpathSync(args[2]), realpathSync(active.target));
    return realpathSync(active.target);
  }

  function conversation(source, text) {
    const session = randomUUID(), transcript = join(home, '.claude/projects', session + '.jsonl');
    const { hooks } = readJSON(join(home, '.claude/settings.json'));
    function hook(event) {
      const command = hooks?.[event]?.[0]?.hooks?.[0]?.command;
      assert.match(command, /capture-cli\.mjs/u, 'Missing Claude Code ' + event + ' hook');
      const input = JSON.stringify({ hook_event_name: event, source, session_id: session, transcript_path: transcript });
      const result = launch(f, '-c', [command], { node: '/bin/sh', input });
      assert.equal(result.status, 0, result.stderr);
    }
    function say(text) {
      writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
        timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n',
      { mode: 0o600, flag: 'a' });
      hook('Stop');
    }
    // A new transcript appears only after SessionStart, even for a fork.
    hook('SessionStart');
    say(text);
    return say;
  }

  const forgotten = 'Synthetic violet skyway ' + randomUUID();
  function assertAbsent(database) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const path = database + suffix;
      if (!suffix || existsSync(path)) assert.equal(readFileSync(path).includes(forgotten), false,
        'Forgotten text in ' + (suffix || 'database'));
    }
  }

  function checkStore(database, expected) {
    assertAbsent(database);
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT * FROM cairn_memories').all(), []);
      const rows = db.prepare('SELECT content FROM cairn_raw_messages').all();
      // The table keeps the messages of one conversation together, not the order in time.
      assert.deepEqual(rows.map(row => JSON.parse(row.content)).sort(), [...expected].sort());
    } finally { db.close(); }
  }

  function stop() {
    const stopped = operator(f, ['daemon', 'stop', '--local'], { entry });
    const status = operator(f, ['daemon', 'status', '--local'], { entry });
    // Mac sessions run directly over stdio and exit with the MCP child.
    if (process.platform === 'darwin') {
      assert.equal(stopped, 'daemon_platform\n');
      assert.equal(status, 'daemon_platform\n');
    } else {
      assert.equal(JSON.parse(stopped).still_running, 0);
      for (const daemon of JSON.parse(status).daemons) assert.equal(daemon.running, false);
    }
  }

  const original = await install();
  const first = 'Synthetic lapis arch ' + randomUUID();
  const { command, args: [server, ...args] } = claude(f);
  function call(name, values) {
    const result = launch(f, server, args, { node: command, input: tool(name, values) });
    assert.equal(result.status, 0, result.stderr);
    const reply = JSON.parse(JSON.parse(result.stdout).result.content[0].text);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.value;
  }
  try {
    conversation('startup', first);
    checkStore(original, [first]);
    const { id, revision } = call('remember_memory', { content: forgotten }).memory;
    const db = new DatabaseSync(original, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM cairn_memories WHERE instr(body, ?)').get(forgotten).n, 1);
    } finally { db.close(); }
    assert.equal(call('forget_memory', { memoryId: id, expectedRevision: revision }).forgotten, true);
  } finally { stop(); }
  assertAbsent(original);

  operator(f, ['uninstall', '--local', '--yes', '--purge-config'], { entry });
  const database = await install();
  try {
    assert.notEqual(database, original);
    checkStore(database, []);
    // A fork starts with copied history, which is not saved again. What is said next in it is saved.
    const say = conversation('fork', forgotten);
    checkStore(database, []);
    const next = 'Synthetic copper meadow ' + randomUUID();
    say(next);
    checkStore(database, [next]);
    const fresh = 'Synthetic amber lighthouse ' + randomUUID();
    conversation('startup', fresh);
    checkStore(database, [next, fresh]);
  } finally { stop(); }
}

test('first macOS setup cuts over, saves Claude Code turns and keeps forgotten fork text out after reinstall',
  { skip: process.platform !== 'darwin', timeout: 300000 }, firstInstall);

test('portable replay of the first Claude Code install, forget and reinstall',
  { skip: process.platform !== 'linux', timeout: 300000 }, firstInstall);
