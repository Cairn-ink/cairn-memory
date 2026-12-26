import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';

export const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const clients = ['claude', 'codex'];
const json = (f, path) => existsSync(path) ? JSON.parse(fileEntry(f, path).data) : undefined;
const write = (path, data) => writeFileSync(path, data, { mode: 0o600 });
const mkdir = path => mkdirSync(path, { mode: 0o700, recursive: true });
function child(f, program, args, input) {
  const r = spawnSync(program, args, { cwd: f.parent, env: f.env, encoding: 'utf8', input,
    timeout: 30000, killSignal: 'SIGKILL' });
  assert.ifError(r.error);
  return r;
}

// The binary that answers version and schema probes must also parent the hook.
function installClients(f) {
  for (const name of clients) {
    const state = join(f.parent, name + '.json');
    const formatEvidence = join(checkout, 'integrations/codex/test/fixtures');
    write(state, JSON.stringify(name === 'claude' ? {} : { version: '0.162.0', formatEvidence }));
    const binary = join(f.bin, name);
    const script = name === 'claude' ? binary : join(f.parent, 'codex.mjs');
    write(script, '#!' + process.execPath + '\n' + fixtureBinaryGuard(f.parent) +
      'process.env.FAKE_STATE=' + JSON.stringify(state) + ';process.env.FAKE_CALLS=' + JSON.stringify(state + 'l') + ';\n' +
      readFileSync(new URL('./fake-' + name + '.mjs', import.meta.url), 'utf8'));
    chmodSync(script, 0o700);
    if (name === 'claude') continue;
    // Reparent the native launcher as in the wire qualification fixture.
    // Otherwise an outer client can be mistaken for the session owner.
    const source = `#include <unistd.h>
#include <sys/wait.h>
#include <string.h>
int main(int argc, char **argv) {
  if (argc == 3 && !strcmp(argv[1],"run-hook")) {
    int status, report[2];
    if (pipe(report)) return 120;
    pid_t branch = fork();
    if (branch < 0) return 121;
    if (!branch) {
      close(report[0]);
      pid_t original = getpid();
      pid_t native = fork();
      if (native < 0) _exit(122);
      if (native) _exit(0);
      alarm(25);
      while (getppid() == original) usleep(1000);
      pid_t pid = fork();
      if (!pid) {
        close(report[1]);
        execl("/bin/sh","sh","-c",argv[2],NULL);
        _exit(125);
      }
      unsigned char result = pid > 0 && waitpid(pid,&status,0)==pid && WIFEXITED(status)
        ? WEXITSTATUS(status) : 126;
      if (write(report[1],&result,1)!=1) _exit(127);
      _exit(0);
    }
    close(report[1]);
    unsigned char result;
    if (waitpid(branch,&status,0)!=branch || read(report[0],&result,1)!=1) return 128;
    return result;
  }
  char *args[argc+2];
  args[0]=${JSON.stringify(process.execPath)};
  args[1]=${JSON.stringify(script)};
  for (int i=1;i<=argc;i++) args[i+1]=argv[i];
  execv(args[0],args);
  return 127;
}`;
    const result = spawnSync('cc', ['-x', 'c', '-', '-o', binary], { cwd: f.parent, input: source,
      env: { HOME: f.home, TMPDIR: f.parent, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const evidence = json(f, join(formatEvidence, 'binary-0.162.0/format.json'));
    appendFileSync(binary, Object.values(evidence.hooks).map(v => JSON.stringify(v, null, 2)).join('\n') +
      '\n' + SERDE_MARKERS.join('\n'));
  }
}

// These paths can be named by device and inode in a receipt. Keep removed
// files outside the home so restoring a snapshot can restore that identity.
function pinned(path) {
  return path.endsWith('/.cairn-memory/core-local.mjs') || /[/][.]cairn-memory[/]data[/](?:[^/]+[.]sqlite|[.]cairn-retired-[^/]+)$/.test(path);
}

function fixture(parent, installer, compileCache) {
  const home = join(parent, 'home'), bin = join(parent, 'bin'), root = join(home, '.cairn-memory');
  const cache = join(parent, 'cache'), removed = join(parent, 'removed');
  for (const path of [home, bin, cache, removed]) mkdir(path);
  const f = { removed, cache: new Map(), parent, home, bin, root, installer, env: { HOME: home, CODEX_HOME: join(home, '.codex'),
    NODE_COMPILE_CACHE: compileCache, TMPDIR: parent, PATH: bin, LANG: 'C.UTF-8', CAIRN_SETUP_NPM_CACHE: cache, CAIRN_SETUP_NPM_OFFLINE: '1' },
    native: { claude: join(home, '.claude/settings.json'), codex: join(home, '.codex/hooks.json') },
    preload: join(parent, 'offline.mjs'), interactive: join(parent, 'questions.mjs') };
  installClients(f);
  write(f.interactive, `
    import { main } from ${JSON.stringify(join(installer, 'packages/setup/lib/setup.mjs'))};
    process.exitCode = await main(process.argv.slice(2), { interactive: true, prompt: async text => {
      if (/saving back on/i.test(text)) { console.log('ANSWERED YES'); return 'y'; }
      return 'n';
    } });`);
  write(f.preload, `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import promises from 'node:fs/promises';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    ${pinned.toString()}
    // Link only at the unlink call, after ownership checks. No extra
    // link remains visible to the next command or its hooks.
    function save(path) {
      if (typeof path !== 'string' || !path.startsWith(${JSON.stringify(root + '/')}) || !pinned(path)) return;
      const stat = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1n) return;
      const copy = join(${JSON.stringify(removed)}, String(stat.ino));
      fs.linkSync(path, copy);
      return copy;
    }
    const unlink = fs.unlinkSync, remove = promises.unlink;
    fs.unlinkSync = path => {
      const copy = save(path);
      try { return unlink(path); }
      catch (e) { if (copy) unlink(copy); throw e; }
    };
    promises.unlink = async path => {
      const copy = save(path);
      try { return await remove(path); }
      catch (e) { if (copy) unlink(copy); throw e; }
    };
    const stop = process.env.SYNTHETIC_STOP;
    const parent = Number(process.env.SYNTHETIC_PARENT);
    const spawn = cp.spawn;
    const instrument = (program, args, options) => {
      if (options?.env && process.env.NODE_COMPILE_CACHE) {
        options = { ...options, env: { ...options.env, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } };
      }
      if (stop !== 'stopped' || parent || !args?.some(a => a.endsWith('local-setup-cli.mjs'))) return [program, args, options];
      return [program, ['--import', import.meta.url, ...args], { ...options, env: { ...options.env,
        SYNTHETIC_PARENT: String(process.pid), SYNTHETIC_STOP: stop } }];
    };
    const syncSpawn = cp.spawnSync;
    cp.spawnSync = (...args) => syncSpawn(...instrument(...args));
    cp.spawn = (program, args, options) => {
      if (program === 'npm') {
        if (!args.at(-1).endsWith('.tgz')) throw Error('unexpected npm invocation');
        const modules = join(args[args.indexOf('--prefix') + 1], 'node_modules');
        fs.mkdirSync(modules, { recursive: true });
        cp.execFileSync('/usr/bin/tar', ['-xzf', args.at(-1), '-C', modules], { env: { PATH: '/usr/bin:/bin' } });
        const pkg = JSON.parse(fs.readFileSync(join(modules, 'package/package.json')));
        fs.renameSync(join(modules, 'package'), join(modules, pkg.name));
        if (pkg.name === 'cairn-memory-core-local-candidate') return spawn(process.execPath, ['-e', ''], options);
        for (const name of ['@modelcontextprotocol/core', '@modelcontextprotocol/server', 'zod', 'tiktoken']) {
          fs.cpSync(join(${JSON.stringify(checkout)}, 'adapters', name === 'tiktoken' ? 'openai' : 'mcp',
            'node_modules', name), join(modules, name), { recursive: true });
        }
        return spawn(process.execPath, ['-e', ''], options);
      }
      return spawn(...instrument(program, args, options));
    };
    function observe(path) {
      if (!stop || !String(path).endsWith('.json')) return;
      if (!fs.existsSync(path) || !fs.statSync(path).isFile()) return;
      const value = JSON.parse(fs.readFileSync(path));
      if ((stop === 'uninstall' && value.state === 'uninstalling') ||
          (stop === 'decision' && path.endsWith('/capture-settings.json') && value.clients.claude?.enabled === false) ||
          (stop === 'stopped' && ((path.endsWith('/binding.json') && value.phase === 'staged') ||
            (path.endsWith('/installation.json') && value.phase === 'disabling'))) ||
          (stop === 'confirm-before' && path.endsWith('/activation.json') && value.phase === 'staging') ||
          (stop === 'confirm-after' && path.endsWith('/activation.json') && value.phase === 'sealed') ||
          (stop === 'cancellation' && value.migration?.cutover?.aborting)) {
        if (parent) process.kill(parent, 'SIGKILL');
        process.kill(process.pid, 'SIGKILL');
      }
    }
    const rename = promises.rename, sync = fs.renameSync;
    promises.rename = async (from, to) => { await rename(from, to); observe(to); };
    fs.renameSync = (from, to) => { sync(from, to); observe(to); };
    syncBuiltinESMExports();`);
  return f;
}

function invoke(f, command, legacy = false, stop) {
  assertFixtureClients(f.env, f.parent);
  const entry = legacy ? join(f.installer, 'packages/setup/test/legacy-setup.mjs') :
    command === 'interactive' ? f.interactive : join(f.installer, 'packages/setup/bin/memory.mjs');
  return child({ ...f, env: { ...f.env, SYNTHETIC_STOP: stop } }, process.execPath, ['--import', f.preload, entry,
    ...(command === 'interactive' ? 'setup --local' : command).split(' '), '--lang', 'en']);
}

function hooks(f, name) {
  const map = {};
  for (const [event, groups] of Object.entries(json(f, f.native[name])?.hooks ?? {})) {
    const commands = groups.flatMap(group => group.hooks).map(h => h.command)
      .filter(cmd => /capture-cli\.mjs|local-setup-cli/.test(cmd));
    if (commands.length) map[event] = commands;
  }
  return map;
}
function turn(f, name, session, commands, start, marker) {
  const codex = name === 'codex';
  const folder = join(f.home, codex ? '.codex/sessions' : '.claude/projects/synthetic');
  mkdir(folder);
  const path = join(folder, session + '.jsonl');
  const first = !existsSync(path);
  if (first) write(path, codex ? JSON.stringify({ type: 'session_meta', payload: { id: session,
    cli_version: '0.162.0', history_mode: 'paginated', source: 'cli', originator: 'codex-tui' } }) + '\n' : '');
  function fire(event) {
    for (const command of commands[event] ?? []) {
      const payload = JSON.stringify({ session_id: session, transcript_path: path, hook_event_name: event,
        ...(event === 'SessionStart' && { source: first ? 'startup' : 'resume' }) });
      const r = codex ? child(f, join(f.bin, name), ['run-hook', command], payload) :
        child(f, '/bin/sh', ['-c', command], payload);
      assert.equal(r.signal, null, name + ' ' + event + ' ' + marker);
      // A removed hook can refer to a retired executable. Its status alone
      // cannot establish whether a marker was archived.
    }
  }
  if (start) fire('SessionStart');
  fire('UserPromptSubmit');
  const id = randomUUID(), timestamp = new Date().toISOString();
  const content = [{ type: 'text', text: marker }];
  appendFileSync(path, JSON.stringify(codex ? { type: 'event_msg', timestamp, payload: { type: 'item_completed',
    thread_id: session, turn_id: id, item: { type: 'UserMessage', id, content } } } :
    { type: 'user', timestamp, uuid: id, promptSource: 'typed', message: { role: 'user', content } }) + '\n');
  fire('Stop');
}

function rows(f) {
  const result = [];
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'engine') scan(path);
        continue;
      }
      if (!entry.isFile() || !/sqlite|retired/.test(entry.name) || /-(shm|wal|journal)$/.test(path)) continue;
      if (!fileEntry(f, path).data.subarray(0,16).equals(Buffer.from('SQLite format 3\0'))) continue;
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name);
        for (const [table, field] of [['raw_parts','CAST(sealed AS TEXT)'], ['memories','content'],
          ['cairn_raw_messages','content'], ['cairn_memories','body']]) {
          if (!tables.includes(table)) continue;
          for (const { value } of db.prepare('SELECT ' + field + ' AS value FROM ' + table).all()) {
            result.push({ path, table, value });
          }
        }
      } finally { db.close(); }
    }
  }
  scan(f.home);
  return result;
}
export const commands = {
  setup: 'setup --local',
  codexSetup: 'setup --local --client codex',
  on: 'setup --local --capture',
  off: 'setup --local --no-capture',
  claudeOff: 'setup --local --no-capture --client claude',
  configOff: 'config --local-capture off',
  activate: 'local-cutover --activate',
  confirm: 'local-cutover --confirm',
  abort: 'local-cutover --abort',
  uninstall: 'uninstall --local --yes',
  detach: 'uninstall --local --yes --client codex',
  interactive: 'interactive',
  appear: 'appear',
};
const names = Object.keys(commands);
const states = [
  ['empty'], ['opt-out'], ['previous'], ['current'], ['waiting'],
  ['previous-uninstall', 'current-uninstall'],
  ['previous-decision', 'previous-stopped', 'current-decision', 'current-stopped'],
  ['confirm-before', 'confirm-after', 'cancellation'],
  ['previous-off'], ['previous-mixed'], ['current-detached'], ['current-mixed'], ['current-mixed-removed'],
  ['current-purged', 'current-off-purged'],
];
const purge = 'uninstall --local --purge-config --yes';
const regressions = [
  ['current-detached', 'claudeOff', 'setup'],
  ['previous-off', 'appear', 'codexSetup'],
  ['previous-decision', 'setup', 'confirm'],
  ['current-uninstall', 'claudeOff', 'off'],
  ['current-decision', 'setup', 'setup'],
  ['current', 'uninstall', 'setup'],
];
const smoke = ['opt-out', 'previous', 'current', 'waiting', ...states[6], 'confirm-after'];
const offActions = ['off', 'claudeOff', 'configOff'];
const early = [...offActions, 'uninstall', 'detach'];
function toolCounts(number) {
  if (number === 9) return [1];
  return number === 6 || number >= 8 ? [2] : [1, 2];
}

export function orders({ state, tools, ci, known, singles } = {}) {
  const groups = [[], [], [], []];
  let expected = 0;
  for (const [index, variants] of states.entries()) {
    const number = index + 1;
    if (state && number !== state) continue;
    for (const count of toolCounts(number)) {
      if (tools && count !== tools) continue;
      for (const variant of variants) {
        const cases = regressions.filter(([start]) => start === variant && count === (start === 'previous-off' ? 1 : 2));
        const sample = count === 2 && smoke.includes(variant);
        expected += ci ? cases.length + (sample ? 3 : 0) :
          known || singles ? (known ? cases.length : 0) + (singles ? names.length : 0) :
          names.length * (1 + names.length);
        for (const first of names) {
          for (const second of ['', ...names]) {
            const regression = cases.some(([, a, b]) => first === a && second === b);
            if (ci && !regression && !(sample && !second && ['off', 'setup', 'on'].includes(first))) continue;
            if (!ci && (known || singles) && !(known && regression || singles && !second)) continue;
            const priority = regression ? 0 : !second ? 1 :
              early.includes(first) || [6, 7, 8].includes(number) ? 2 : 3;
            groups[priority].push({ state: number + '-' + variant, tools: count, first, second });
          }
        }
      }
    }
  }
  const result = groups.flat();
  assert.equal(result.length, expected);
  assert.equal(new Set(result.map(key)).size, expected);
  return result;
}
export const key = ({ state, tools, first, second }) => [state, tools, first, second].join('\t');

function inspect(f) {
  const d = json(f, join(f.root, 'installation.json'));
  const cutover = d?.migration?.cutover;
  const activation = cutover && json(f, join(f.root, '.cutover-' + cutover.id, 'activation.json'));
  const waiting = Boolean(cutover && activation?.phase !== 'active');
  const prefs = json(f, join(f.root, 'capture-settings.json'))?.clients ?? {};
  const view = { waiting, source: waiting && (!activation || activation.phase === 'staging') ?
    cutover.sourcePath : undefined, opted: !!d?.operation?.currentOnly ||
    Object.values(prefs).some(p => p.currentOnly || p.enabled === false) };
  for (const name of clients) {
    const directory = join(f.root, 'capture', name);
    const phase = json(f, join(directory, 'installation.json'))?.phase;
    const armed = existsSync(directory) && readdirSync(directory).some(entry =>
      entry.startsWith('core-') && json(f, join(directory, entry, 'binding.json'))?.phase === 'armed');
    const native = hooks(f, name);
    view[name] = { native, enabled: prefs[name]?.enabled, armed, phase,
      live: armed || ['active', 'prepared'].includes(phase) ||
        (waiting && existsSync(join(f.root, '.cutover-' + cutover.id, name + '.json'))),
      on: !waiting && (armed || phase === 'active') && Boolean(native.Stop) };
  }
  return view;
}

function model() {
  const m = { markers: [], issues: [], history: [] };
  for (const name of clients) m[name] = { open: randomUUID(), resume: randomUUID(), last: {} };
  return m;
}

function counts(rows, marker) {
  // During verification the source, backup and candidate can all contain
  // the same logical message. Check multiplicity separately in each store.
  const byStore = new Map();
  for (const { path, value } of rows) {
    if (value?.includes(marker)) byStore.set(path, (byStore.get(path) ?? 0) + 1);
  }
  return [...byStore.values()];
}

function remember(f, m) {
  const server = json(f, join(f.home, '.claude.json')).mcpServers['cairn-local'];
  const marker = 'Synthetic amber pier ' + randomUUID();
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'remember_memory', arguments: { content: marker } } }) + '\n';
  try {
    const r = child(f, server.command, server.args, input);
    assert.equal(r.status, 0, r.stderr);
    m.markers.push({ name: 'claude', marker, saved: true, memory: true });
  } finally {
    invoke(f, 'daemon stop --local');
  }
  assert.ok(counts(rows(f), marker).length, 'memory was not committed');
}

// Keep the expectation for a tool separately from its observed switch and rows.
// In particular a missing hook cannot discharge an obligation to keep saving.
function check(f, m, action, code, explicit = false) {
  const view = inspect(f), before = m.view;
  const successfulSetup = code === 0 && (commands[action]?.startsWith('setup ') || action === 'interactive');
  const turns = [];
  for (const name of clients) {
    const state = m[name], now = view[name], prior = before?.[name];
    const covered = offActions.includes(action) && (action !== 'claudeOff' || name === 'claude');
    const removed = ['uninstall', 'purge'].includes(action) || (action === 'detach' && name === 'codex');
    if (removed && code === 0) state.keep = false;
    if (covered) {
      state.keep = false;
      state.off = true;
      state.grace = code !== 0 && prior?.phase === 'active' && !prior.armed;
    }
    if (explicit && now.enabled === true) {
      state.off = false;
      state.blocked = false;
    }
    if (now.enabled === false) state.off = true;
    if (successfulSetup || now.armed) state.grace = false;
    if (!explicit && before?.opted && !prior.live && !state.keep) state.blocked = true;
    if (now.native.Stop) state.last = now.native;
    const mustStop = state.off && !state.grace;
    const expect = now.on && !mustStop && !state.blocked;
    for (const type of ['open', 'resume']) {
      const marker = 'Synthetic ' + name + ' ' + type + ' ' + randomUUID();
      const reopened = type === 'resume';
      turn(f, name, state[type], reopened ? now.native : state.last, reopened || !before, marker);
      turns.push({ name, type, marker, covered, mustStop, expect, required: expect && !state.off && (reopened || state.continuous || (name === 'codex' && now.armed)),
        keep: state.keep && !view.waiting, blocked: state.blocked, grace: state.grace });
    }
    // An interrupted turn-off may still save for a moment. That is allowed, never owed.
    if (expect && !state.off) state.keep = true;
    // After a turn-off, even an interrupted one, an open conversation is saved again once it is reopened.
    state.continuous = expect && !state.off && (!before || state.continuous);
  }
  // Setup must stay usable after every completed command unless an upgrade waits for confirmation.
  if (action === 'setup' && code !== 0 && !before?.waiting && !m.interrupted) m.issues.push('setup/refused');
  const data = rows(f);
  for (const entry of [...m.markers, ...turns]) {
    const { name, marker, covered, mustStop, expect, required, keep, blocked, grace, type } = entry;
    const found = counts(data, marker);
    const present = found.length > 0;
    const fail = assertion => m.issues.push(name + '/' + assertion + '/' + marker);
    if (entry.saved !== undefined) {
      if (entry.saved && !present) fail(entry.memory ? 'lost-memory' : 'lost-turn');
      if (!entry.saved && entry.off && present) fail('saved-later');
    } else {
      const now = view[name];
      if (covered && code === 0) {
        if (now.enabled !== false) fail('decision');
        if (Object.keys(now.native).length) fail('hooks');
        if (now.live || now.phase === 'disabling') fail('live');
        if (present) fail('off-success');
      }
      if (mustStop && present) fail('off');
      if (keep && type === 'resume' && !present) fail('peer');
      if (blocked && (present || now.on)) fail('implicit-on');
      if (required && !present) fail('missing');
      if (!expect && !grace && present && !mustStop && !blocked) fail('while-off');
      m.markers.push({ name, marker, saved: present, off: !expect && !grace });
    }
    if (found.some(n => n > 1)) fail('duplicate');
  }
  m.view = view;
}

function execute(f, m, action, stop) {
  if (action === 'appear') {
    const binary = join(f.bin, 'codex');
    if (!existsSync(binary)) renameSync(join(f.parent, 'absent'), binary);
    m.history.push(0);
    return;
  }
  const command = action === 'legacy' ? commands.setup : action === 'purge' ? purge : commands[action];
  const r = invoke(f, command, action === 'legacy', stop);
  assert.equal(r.signal, stop ? 'SIGKILL' : null, action + ' ' + stop + ' ' + r.stdout + r.stderr);
  if (stop) {
    for (const path of [join(f.root, '.setup.lock'), join(f.env.CODEX_HOME, '.cairn-setup.lock'),
      ...clients.map(name => join(f.root, 'capture', name, '.setup.lock'))]) {
      if (existsSync(path)) unlinkSync(path);
    }
  }
  m.history.push(r.signal ?? r.status);
  return r;
}
// Starts with the same history through the first probe share one home.
// All branches retain the same two transcript inodes per client.
function family(state) {
  // A purge deletes files that the other starts need back with the same inode.
  if (state.endsWith('-purged')) return state;
  if (['6-current-uninstall', '7-current-decision'].includes(state)) return 'fresh';
  if (state.startsWith('8-')) return '5-waiting';
  if (state.includes('current')) return '4-current';
  if (state.includes('previous')) return '3-previous';
  return state;
}

function prepare(f, m, action) {
  const r = execute(f, m, action);
  assert.equal(r.status, 0, action + ' ' + r.stdout + r.stderr);
}

function seed(f, state, tools) {
  const m = f.beforeUpgrade ? structuredClone(f.beforeUpgrade.m) : model();
  if (f.beforeUpgrade) {
    restore(f, f.beforeUpgrade.files);
    prepare(f, m, 'setup');
  } else {
    if (tools === 1) renameSync(join(f.bin, 'codex'), join(f.parent, 'absent'));
    const firstOff = state === 'fresh';
    if (state !== '1-empty') {
      prepare(f, m, firstOff || state === '2-opt-out' ? 'off' : 'legacy');
      if (firstOff) prepare(f, m, 'on');
      if (state !== '2-opt-out') {
        remember(f, m);
        if (!firstOff && /current|waiting/.test(state)) {
          if (state === '5-waiting') f.beforeUpgrade = { m: structuredClone(m), files: snapshot(f) };
          prepare(f, m, 'setup');
          if (state.includes('current')) prepare(f, m, 'confirm');
        }
      }
    }
  }
  if (state === '5-waiting') {
    assert.ok(inspect(f).waiting, state);
    for (const name of clients.slice(0, tools)) m[name].keep = true;
  }
  check(f, m, 'seed', 0);
  if (!['1-empty','2-opt-out','5-waiting'].includes(state)) {
    for (const name of clients.slice(0, tools)) assert.ok(m.view[name].on, state + ' ' + name);
  }
  assert.deepEqual(m.issues, [], 'seed ' + m.issues);
  m.history = [];
  return { m, files: snapshot(f) };
}

function build(f, original, state, tools) {
  restore(f, original.files);
  const m = structuredClone(original.m);
  function transition(action) {
    prepare(f, m, action);
    check(f, m, action, 0);
  }
  if (state === '9-previous-off') transition('off');
  if (state.includes('mixed')) transition('claudeOff');
  if (state === '13-current-mixed-removed') transition('uninstall');
  if (state.endsWith('-off-purged')) transition('off');
  if (state.endsWith('-purged')) transition('purge');
  if (state === '11-current-detached' || (state === '7-current-decision' && tools === 2)) transition('detach');
  if (state.startsWith('6-')) execute(f, m, 'detach', 'uninstall');
  if (state.startsWith('7-')) {
    const action = state.includes('previous') ? 'configOff' : 'claudeOff';
    execute(f, m, action, state.split('-').at(-1));
    m.interrupted = action;
  }
  if (state.startsWith('8-')) execute(f, m, state.endsWith('cancellation') ? 'abort' : 'confirm', state.slice(2));
  if (state.match(/^[678]-/)) check(f, m, m.interrupted ??= 'interruption', 'SIGKILL');
  m.history = [];
  return m;
}

// Cache file bytes only. SQLite queries always run again, including when
// a transaction changes just the WAL. Never cache a parsed mutable record.
function fileEntry(f, path, stat = lstatSync(path, { bigint: true })) {
  assert.ok(stat.isFile(), 'unexpected file type ' + basename(path));
  const old = f.cache.get(path);
  if (old && old.ino === stat.ino && old.stamp === stat.ctimeNs && old.size === stat.size) return old;
  const entry = { mode: Number(stat.mode & 0o777n), stamp: stat.ctimeNs, ino: stat.ino,
    size: stat.size, data: readFileSync(path) };
  f.cache.set(path, entry);
  return entry;
}

// Restore in place. In particular a transcript must keep its inode across
// turns. A copied transcript looks like a different conversation to a hook.
function snapshot(f) {
  const files = new Map();
  function visit(path) {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isDirectory()) {
      files.set(path, { mode: Number(stat.mode & 0o777n) });
      for (const name of readdirSync(path)) visit(join(path, name));
    } else {
      files.set(path, fileEntry(f, path, stat));
    }
  }
  for (const path of [f.home, f.bin, join(f.parent, 'absent'), ...clients.map(n => join(f.parent, n + '.json'))]) {
    if (existsSync(path)) visit(path);
  }
  for (const path of f.cache.keys()) if (!files.has(path)) f.cache.delete(path);
  return files;
}
function equal(a, b) {
  return a && b && a.mode === b.mode && (a.data === b.data || (a.data && b.data && a.data.equals(b.data)));
}
function unchanged(a, b) {
  return a.size === b.size && [...a].every(([path, entry]) => equal(entry, b.get(path)));
}
function restore(f, files) {
  const current = snapshot(f);
  // Park displaced files first, including both sides of a store exchange.
  for (const [path, entry] of current) {
    if (entry.data && pinned(path) && entry.ino !== files.get(path)?.ino) {
      renameSync(path, join(f.removed, String(entry.ino)));
      current.delete(path);
    }
  }
  for (const path of current.keys()) {
    if (!files.has(path) && existsSync(path)) rmSync(path, { recursive: true });
  }
  for (const [path, entry] of files) {
    if (equal(entry, current.get(path))) continue;
    if (entry.data && pinned(path) && !current.has(path)) {
      renameSync(join(f.removed, String(entry.ino)), path);
    }
    if (entry.data) write(path, entry.data);
    else mkdir(path);
    chmodSync(path, entry.mode);
  }
}

// An upgrade attests the source change time as well as its bytes and
// inode. Reissue real commands from before verification if that time
// changed. Restoring bytes alone would create a stale backup refusal.
function stale(snapshot) {
  const path = snapshot?.m.view.source;
  if (!path) return false;
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const saved = snapshot.files.get(path);
  return !stat || !saved || stat.ino !== saved.ino || stat.ctimeNs !== saved.stamp;
}

export const header = 'state\ttools\tfirst\tsecond\texits\tresult\tcoverage\tunchanged\tms';
export async function run(selection, { installer = checkout, minutes = Infinity, completed = new Map(), emit = () => {} } = {}) {
  const start = Date.now(), stop = start + minutes * 60000;
  let executed = 0, elapsed = 0;
  const workspace = createTestWorkspace(null, { prefix: 'capture-' });
  const compileCache = join(workspace.path, 'compile');
  const starts = new Map(), homes = new Map();
  const single = (order, first = order.first) => ({ ...order, first, second: '' });
  const pending = selection.filter(o => !completed.has(key(o)));
  const needed = new Set(pending.filter(o => o.second).map(o => key(single(o))));

  function record(order, history, issues, coverage, same, ms) {
    const line = [key(order), history.join(','), [...new Set(issues)].join(';') || 'passed', coverage, same, ms].join('\t');
    if (issues.length) console.error(line);
    completed.set(key(order), { history, issues, coverage, same });
    emit(line);
  }
  function step(f, prior, action, first) {
    const t = Date.now();
    restore(f, prior.files);
    const m = structuredClone(prior.m);
    const r = execute(f, m, action);
    const same = first && unchanged(prior.files, snapshot(f));
    check(f, m, action, m.history.at(-1), action === 'on' || r?.stdout.includes('ANSWERED YES'));
    const ms = Date.now() - t;
    elapsed += ms;
    executed++;
    return { m, same: same ? 'yes' : 'no', ms };
  }

  try {
    mkdir(compileCache);
    // Visit in priority order. Retain each start and any needed first turns
    // across tiers. A resumed process rebuilds only the prefixes it needs.
    for (const order of pending) {
      if (Date.now() >= stop) break;
      const prefix = key(single(order));
      const first = completed.get(prefix);
      const second = completed.get(key(single(order, order.second)));
      if (order.second && first?.same === 'yes' && second) {
        record(order, [...first.history, ...second.history], [...first.issues, ...second.issues], 'unchanged', '-', 0);
        continue;
      }
      const label = order.state + '/' + order.tools;
      const previous = starts.get(label);
      if (stale(previous?.prefixes.get(prefix))) previous.prefixes.delete(prefix);
      if (!previous || (!previous.prefixes.has(prefix) && stale(previous.base))) {
        const t = Date.now();
        console.log('Building ' + label);
        const root = family(order.state);
        const id = root + '-' + order.tools;
        if (!homes.has(id)) {
          const f = fixture(join(workspace.path, id), installer, compileCache);
          homes.set(id, { f, original: seed(f, root, order.tools) });
        }
        const home = homes.get(id);
        if (stale(home.original)) home.original = seed(home.f, root, order.tools);
        const { f, original } = home;
        const m = build(f, original, order.state, order.tools);
        starts.set(label, { f, base: { m, files: snapshot(f) }, prefixes: new Map() });
        console.log(JSON.stringify({ label, buildMs: Date.now() - t }));
      }
      const { f, base, prefixes } = starts.get(label);
      if (!prefixes.has(prefix)) {
        const turn = step(f, base, order.first, true);
        const { m, ms, same } = turn;
        if (needed.has(prefix)) prefixes.set(prefix, { ...turn, files: snapshot(f) });
        if (!order.second) record(order, m.history, m.issues, 'run', same, ms);
      } else if (!order.second) {
        const { m, same, ms } = prefixes.get(prefix);
        record(order, m.history, m.issues, 'run', same, ms);
      }
      if (order.second) {
        const { m, ms } = step(f, prefixes.get(prefix), order.second, false);
        record(order, m.history, m.issues, 'run', '-', ms);
      }
    }
  } finally { await workspace.cleanup(); }
  const done = selection.map(o => completed.get(key(o))).filter(Boolean);
  const skipped = done.filter(row => row.coverage === 'unchanged').length;
  const failed = done.filter(row => row.issues.length).length;
  console.log(JSON.stringify({ selected: selection.length, covered: done.length, ran: done.length - skipped, skipped,
    failed, executed, msPerCommand: executed && Math.round(elapsed / executed), totalMs: Date.now() - start }));
  return done.length !== selection.length ? 3 : failed ? 1 : 0;
}
export { fixture, invoke };
