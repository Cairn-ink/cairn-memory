import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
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
  const server = (file, command = process.execPath) => ({ type: 'stdio', command, args: args(file, 'serve', client) });
  const current = data.mcpServers[name];
  const previous = current === undefined ? null : previousInstall(current?.args?.[1], current?.command, root);
  if (previous && !isDeepStrictEqual(current, server(previous.entry, previous.node))) throw new Error();
  data.mcpServers[name] = server(entry);
  return { previous, next: JSON.stringify(data, null, 2) + '\n' };
}

async function read(path) {
  try {
    const dir = await lstat(dirname(path));
    if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o022)))) throw new Error();
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4194304 ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) throw new Error();
    return await readFile(path, 'utf8');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function plan(home, env, client, root, entry) {
  const [mcp, settings] = paths(home, env, client);
  const original = await read(mcp);
  const before = await read(settings);
  const { next, previous } = registration(original ?? '', client, entry, root);
  return [{ path: mcp, before: original, next },
    { path: settings, before, next: hooks(before ?? '', client, entry, previous) }];
}

// Claude may reformat its own profile between runs.
function unchanged({ path, before, next }) {
  return before === next || (path.endsWith('.json') && !!before &&
    isDeepStrictEqual(JSON.parse(before), JSON.parse(next)));
}

async function change({ path, before, next }) {
  if (next === before) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (await read(path) !== before) throw new Error();
  if (next === undefined) return unlink(path);
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, next, { flag: 'wx', mode: 0o600 });
    if (await read(path) !== before) throw new Error();
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => {}); }
}

export async function installHandoff({ clients, env, home = homedir(), authorize = prepareConnection, ...options }) {
  const root = join(home, '.cairn-handoff');
  const runtime = await bundle(root);
  const changes = [];
  for (const client of clients) changes.push(...await plan(home, env, client, root, runtime.entry));
  const commit = await authorize({ ...options, clients });
  options.signal?.throwIfAborted();
  await copy(root, runtime);
  const applied = [];
  try {
    for (const step of changes) {
      options.signal?.throwIfAborted();
      if (unchanged(step)) {
        if (await read(step.path) !== step.before) throw new Error();
        continue;
      }
      await change(step);
      applied.unshift({ path: step.path, before: step.next, next: step.before });
    }
    options.signal?.throwIfAborted();
    await commit?.();
  } catch (error) {
    // Never overwrite an edit made by a running host during the browser step.
    for (const step of applied) await change(step).catch(() => {});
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
