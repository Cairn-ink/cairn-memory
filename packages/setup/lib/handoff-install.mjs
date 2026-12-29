import { clientWritable } from './client-permissions.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { prepareConnection, status } from './handoff/cloud.mjs';
import { privatePath } from './handoff/state.mjs';
import { tomlString } from './output.mjs';

const name = 'cairn_handoff';
const display = client => client === 'claude' ? 'Claude Code' : 'Codex';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const owned = '# Cairn temporary handoff';
const args = (entry, ...action) => ['--disable-warning=ExperimentalWarning', entry, ...action];
const posix = value => "'" + value.replaceAll("'", "'\\''") + "'";
const win = value => {
  if (/[%!$&|^<>"\x00-\x1f]/u.test(value)) throw new Error();
  return '"' + value + '"';
};

// A digest keeps npx cache cleanup from breaking later sessions. A fresh
// directory is populated first, then the host settings point to it.
async function bundle(root) {
  const hash = createHash('sha256'), files = [];
  for (const file of ['index', 'cloud', 'state', 'server']) {
    const data = await readFile(new URL('./handoff/' + file + '.mjs', import.meta.url));
    hash.update(file).update('\0').update(data).update('\0');
    files.push([file + '.mjs', data]);
  }
  const folder = join(root, 'runtime', hash.digest('hex'));
  return { files, folder, entry: join(folder, 'index.mjs') };
}

async function copy(root, runtime) {
  for (const directory of [root, dirname(runtime.folder), runtime.folder]) {
    await mkdir(directory, { mode: 0o700, recursive: true });
    privatePath(directory, true);
  }
  for (const [name, bytes] of runtime.files) {
    const path = join(runtime.folder, name);
    try { await writeFile(path, bytes, { flag: 'wx', mode: 0o600 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    privatePath(path);
    if (!(await readFile(path)).equals(bytes)) throw new Error();
  }
}

function paths(home, env, client) {
  if (client === 'codex') {
    const dir = resolve(env.CODEX_HOME || join(home, '.codex'));
    return [join(dir, 'config.toml'), join(dir, 'hooks.json')];
  }
  const dir = env.CLAUDE_CONFIG_DIR && resolve(env.CLAUDE_CONFIG_DIR);
  return [join(dir || home, '.claude.json'), join(dir || join(home, '.claude'), 'settings.json')];
}

// Desktop apps can use the same user profile even if the terminal cannot
// find their CLI. Do not create or infer a profile from an empty directory.
export async function desktopProfiles({ clients, env, home = homedir() }) {
  const found = [];
  for (const client of clients) {
    const [mcp, settings] = paths(home, env, client);
    const text = await read(mcp);
    if (text === undefined && (client !== 'claude' || await read(settings) === undefined)) continue;
    if (text?.includes('cairn-local') || text?.includes('cairn_local')) throw new Error();
    found.push(client);
  }
  return found;
}

function hook(client, event, entry, node = process.execPath) {
  const quote = process.platform === 'win32' ? win : posix;
  const command = [node, ...args(entry, 'hook', client, event)].map(quote).join(' ');
  const post = event === 'PostToolUse';
  return {
    ...(event === 'UserPromptSubmit' ? {} : {
      matcher: '^mcp__cairn_handoff__handoff_' + (post ? 'send$' : ''),
    }),
    hooks: [{ type: 'command', command, timeout: post ? (client === 'codex' ? 420 : 120) : 4, ...(post && { async: true }) }],
  };
}

function hooks(text, client, entry, previous) {
  const value = JSON.parse(text || '{}');
  if (!object(value)) throw new Error();
  if (value.hooks === undefined) value.hooks = {};
  if (!object(value.hooks) || value.disableAllHooks === true) throw new Error();
  const events = ['UserPromptSubmit', 'PostToolUse'];
  if (client === 'claude') events.push('PreToolUse');
  for (const event of events) {
    const groups = value.hooks[event] ?? [];
    if (!Array.isArray(groups) || groups.some(group => !Array.isArray(group?.hooks))) throw new Error();
    const current = hook(client, event, entry);
    const commands = [current.hooks[0].command];
    if (previous) commands.push(hook(client, event, previous.entry, previous.node).hooks[0].command);
    // Codex remembers approvals by position and content. Upgrade the first
    // matching command in place, and remove only duplicates we own.
    let placed = false;
    const next = [];
    for (const group of groups) {
      const items = [];
      for (const item of group.hooks) {
        if (!commands.includes(item?.command)) {
          items.push(item);
        } else if (!placed) {
          placed = true;
          if (group.matcher === current.matcher) {
            items.push(current.hooks[0]);
          } else {
            // Restore our matcher without applying it to another hook.
            if (items.length) next.push({ ...group, hooks: items.splice(0) });
            next.push(current);
          }
        }
      }
      if (items.length || !group.hooks.length) next.push({ ...group, hooks: items });
    }
    if (!placed) next.push(current);
    value.hooks[event] = next;
  }
  return JSON.stringify(value, null, 2) + '\n';
}

// Node version managers change the absolute executable path. Use the prior
// path only to recognize the exact old registration and hooks, never to run it.
function previousInstall(entry, node, root) {
  if (typeof node !== 'string' || !isAbsolute(node) || typeof entry !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(basename(dirname(entry))) ||
      entry !== join(root, 'runtime', basename(dirname(entry)), 'index.mjs')) throw new Error();
  return { entry, node };
}

function codexBlock(entry, node = process.execPath) {
  return [owned, '[mcp_servers.cairn_handoff]', 'command = ' + tomlString(node),
    'args = [' + args(entry, 'serve', 'codex').map(tomlString).join(', ') + ']', '# End Cairn temporary handoff', ''].join('\n');
}

const server = (entry, node = process.execPath) => ({ type: 'stdio', command: node, args: args(entry, 'serve', 'claude') });
const entryIn = text => JSON.parse(text || '{}').mcpServers?.[name];

function registration(text, client, entry, root) {
  if (client === 'codex') {
    const pattern = /^# Cairn temporary handoff\n\[mcp_servers\.cairn_handoff\]\ncommand = (.*)\nargs = (.*)\n# End Cairn temporary handoff\n/mu;
    const match = text.match(pattern);
    const previous = match && previousInstall(JSON.parse(match[2])[1], JSON.parse(match[1]), root);
    if (match && match[0] !== codexBlock(previous.entry, previous.node)) throw new Error();
    // Inline TOML tables are sealed. Appending a child table would prevent
    // Codex from loading the entire profile. Check quoted ASCII escapes too.
    const rest = text.replace(pattern, '').replace(/\\(?:u00|U000000|x)([0-9a-fA-F]{2})/gu,
      (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (rest.includes(name) || rest.includes(owned) ||
        /^[ \t\uFEFF]*(?:mcp_servers|'mcp_servers'|"mcp_servers")[ \t]*=/mu.test(rest)) throw new Error();
    const block = codexBlock(entry);
    return { previous, next: match ? text.replace(pattern, () => block) : text + (text && !text.endsWith('\n') ? '\n' : '') + block };
  }
  const data = JSON.parse(text || '{}');
  if (!object(data)) throw new Error();
  if (data.mcpServers === undefined) data.mcpServers = {};
  if (!object(data.mcpServers)) throw new Error();
  const current = data.mcpServers[name];
  const previous = current === undefined ? null : previousInstall(current?.args?.[1], current?.command, root);
  if (previous && !isDeepStrictEqual(current, server(previous.entry, previous.node))) throw new Error();
  data.mcpServers[name] = server(entry);
  return { previous, next: JSON.stringify(data, null, 2) + '\n' };
}

export async function read(path) {
  try {
    const dir = await lstat(dirname(path));
    if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || clientWritable(dirname(path), dir)))) throw new Error();
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4194304 ||
        (process.getuid && (stat.uid !== process.getuid() || clientWritable(path, stat)))) throw new Error();
    return await readFile(path, 'utf8');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function plan(home, env, client, root, entry) {
  const [mcp, settings] = paths(home, env, client);
  const original = await read(mcp);
  const before = await read(settings);
  const { next, previous } = registration(original ?? '', client, entry, root);
  return [{ path: mcp, before: original, next, previous },
    { path: settings, before, next: hooks(before ?? '', client, entry, previous) }];
}

// Claude may reformat its own profile between runs.
function unchanged({ path, before, next }) {
  return before === next || (path.endsWith('.json') && !!before &&
    isDeepStrictEqual(JSON.parse(before), JSON.parse(next)));
}

const busy = () => Object.assign(new Error(), { code: 'handoff_busy' });

async function change({ path, before, next }) {
  if (next === before) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (await read(path) !== before) throw busy();
  if (next === undefined) return unlink(path);
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, next, { flag: 'wx', mode: 0o600 });
    await read(path);
    // No waiting between the last look and the rename: it keeps the gap, in
    // which a write of the host would be lost, as short as we can make it.
    if ((existsSync(path) ? readFileSync(path, 'utf8') : undefined) !== before) throw busy();
    try { renameSync(temp, path); }
    catch (error) {
      // Windows refuses while the host has the file open.
      throw process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code) ? busy() : error;
    }
  } finally { await unlink(temp).catch(() => {}); }
}

// A running Claude Code rewrites its own profile all the time. Read the file
// again for every try and add only our part, so that nothing it wrote is lost.
// Codex does not: `expected` holds its files, and an edit there stops the setup.
export async function merge(path, add, signal, expected) {
  for (let tries = 1; ; tries++) {
    signal?.throwIfAborted();
    const before = await read(path);
    if (expected.has(path) && expected.get(path) !== before) throw busy();
    const step = { path, before, next: add(before ?? '') };
    if (unchanged(step)) return;
    try {
      await change(step);
      if (expected.has(path)) expected.set(path, step.next);
      return { path, before: step.next, next: before };
    } catch (error) {
      if (error.code !== 'handoff_busy' || expected.has(path) || tries === 20) throw error;
      await sleep(25 + Math.random() * 50);
    }
  }
}

// Takes our part out again and puts back what `before` had in its place.
function withdraw(text, before, entry, previous) {
  const value = JSON.parse(text || '{}'), old = JSON.parse(before || '{}');
  if (isDeepStrictEqual(value.mcpServers?.[name], server(entry))) {
    if (old.mcpServers?.[name] === undefined) delete value.mcpServers[name];
    else value.mcpServers[name] = old.mcpServers[name];
    if (!old.mcpServers && !Object.keys(value.mcpServers).length) delete value.mcpServers;
  }
  const items = groups => (Array.isArray(groups) ? groups : []).flatMap(group => Array.isArray(group?.hooks) ? group.hooks : []);
  for (const event of Object.keys(value.hooks ?? {})) {
    const command = hook('claude', event, entry).hooks[0].command;
    if (!items(value.hooks[event]).some(item => item?.command === command)) continue;
    // A partial setup may have had only some of these hooks.
    const earlier = previous && hook('claude', event, previous.entry, previous.node).hooks[0].command;
    const had = items(old.hooks?.[event]).filter(item => item?.command === earlier || item?.command === command);
    value.hooks[event] = value.hooks[event].map(group => !Array.isArray(group?.hooks) ? group
      : { ...group, hooks: group.hooks.flatMap(item => item?.command === command ? had.splice(0) : [item]) })
      .filter(group => !Array.isArray(group?.hooks) || group.hooks.length);
    if (!value.hooks[event].length && !old.hooks?.[event]) delete value.hooks[event];
  }
  if (value.hooks && !old.hooks && !Object.keys(value.hooks).length) delete value.hooks;
  return JSON.stringify(value, null, 2) + '\n';
}

async function register(home, env, client, root, entry, { signal, applied, start, expected }) {
  const [mcp, settings] = paths(home, env, client);
  const { previous, was } = start.get(client);
  let written = 0;
  for (const [path, add] of [
    [mcp, text => {
      const { next } = registration(text, client, entry, root);
      // Somebody may have replaced or removed our entry during the browser step.
      if (client === 'claude' && ![was, server(entry)].some(value => isDeepStrictEqual(entryIn(text), value))) throw new Error();
      return next;
    }],
    [settings, text => hooks(text, client, entry, previous)],
  ]) {
    const undo = await merge(path, add, signal, expected);
    if (undo) { applied.unshift({ ...undo, client }); written++; }
  }
  return written;
}

export async function installHandoff({ clients, env, home = homedir(), authorize = prepareConnection, ...options }) {
  const root = join(home, '.cairn-handoff');
  const runtime = await bundle(root);
  const applied = [], start = new Map(), expected = new Map();
  // Refuse settings that we cannot edit before the browser opens.
  for (const client of clients) {
    const steps = await plan(home, env, client, root, runtime.entry);
    if (client === 'codex') for (const { path, before } of steps) expected.set(path, before);
    start.set(client, { previous: steps[0].previous, was: client === 'claude' ? entryIn(steps[0].before) : undefined });
  }
  const commit = await authorize({ ...options, clients });
  options.signal?.throwIfAborted();
  await copy(root, runtime);
  try {
    // A host that read its file just before our write puts the old text back.
    // Look again after a moment, and stop when nothing was missing.
    for (let round = 1; ; round++) {
      let written = 0;
      for (const client of clients) {
        written += await register(home, env, client, root, runtime.entry,
          { signal: options.signal, applied, start, expected });
      }
      if (!written) break;
      if (round === 5) throw busy();
      await sleep(250);
    }
    options.signal?.throwIfAborted();
    await commit?.();
  } catch (error) {
    // Never overwrite an edit made by a running host. If Claude Code wrote after
    // us, take only our part out. An entry without a sign-in would be useless.
    const version = basename(dirname(runtime.entry)), left = new Set();
    for (const { client, ...step } of applied) {
      try {
        await change(step).catch(async failed => {
          if (client !== 'claude' || failed.code !== 'handoff_busy') throw failed;
          // A removed or empty file holds nothing of ours.
          if (await read(step.path)) await merge(step.path, text => withdraw(text, step.next, runtime.entry, start.get(client).previous), undefined, expected);
        });
        // Our part can still be there in a form that we do not recognize.
        if (start.get(client).previous?.entry !== runtime.entry && (await read(step.path))?.includes(version)) left.add(step.path);
      } catch { left.add(step.path); }
    }
    // Name each file that we could not clean up or cannot read.
    if (left.size) error.left = [...left];
    throw error;
  }
}

// A desktop profile alone is not evidence that this client uses handoff.
export async function hasHandoffRegistration(client, env = process.env, home = homedir()) {
  try {
    const [mcp] = paths(home, env, client);
    const text = await read(mcp);
    if (!text?.includes(name)) return false;
    const root = join(home, '.cairn-handoff');
    const { entry } = await bundle(root);
    return !!registration(text, client, entry, root).previous;
  } catch { return false; }
}

export async function showHandoffStatus({ env, clients, write, t, home = homedir(), saved = status }) {
  const root = join(home, '.cairn-handoff');
  for (const client of clients) {
    try {
      const [mcp] = paths(home, env, client);
      const text = await read(mcp);
      if (!text?.includes(name)) {
        // A valid grant can outlive the app profile that used it. Keep
        // memory-only installs quiet and never re-register on a status check.
        if (saved(client)) write(t('handoff_missing', { client: display(client) }));
        continue;
      }
      const runtime = await bundle(root);
      const steps = await plan(home, env, client, root, runtime.entry);
      const exact = steps.every(unchanged);
      if (exact) {
        for (const [name, bytes] of runtime.files) {
          const path = join(runtime.folder, name);
          privatePath(path);
          if (!(await readFile(path)).equals(bytes)) throw new Error();
        }
      }
      write(t(exact && saved(client) ? 'handoff_saved' : 'handoff_check', { client: display(client) }));
    } catch { write(t('handoff_check', { client: display(client) })); }
  }
}
