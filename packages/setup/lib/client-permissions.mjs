import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { othersCanWrite } from '../runtime/integrations/client/own-group.mjs';
import { observedHosts, resolveCLI } from '../runtime/integrations/codex/qualification.mjs';

// A coordinated install may inspect the same profile several times. Never
// reuse an ACL result across commands or after a mode or inode change.
const inspections = new AsyncLocalStorage();
export function withClientChecks(work, run = spawnSync) {
  if (inspections.getStore()) return work();
  return inspections.run({ cache: new Map(), run }, work);
}

export function clientWritable(path, info, run = inspections.getStore()?.run) {
  if (othersCanWrite(info)) return true;
  if (!run || process.platform !== 'linux' || !(Number(info.mode) & 0o020)) return false;
  const cache = inspections.getStore()?.cache;
  const key = JSON.stringify([path, String(info.dev), String(info.ino), String(info.mode)]);
  if (cache?.has(key)) return cache.get(key);
  let refused = true;
  try {
    const result = run('/bin/ls', ['-ld', '--', path], {
      env: { LC_ALL: 'C' }, shell: false, encoding: 'utf8', timeout: 2000, maxBuffer: 16384,
    });
    // A space or SELinux context dot is unambiguous. Refuse '+' and unknown output.
    refused = !!result.error || result.status !== 0 || !/^[-d](?:[r-][w-][xsS-]){2}[r-][w-][xtT-]\.?[ \t]+\d+\s/u.test(result.stdout);
  } catch { /* No evidence that the group bits describe the whole access list. */ }
  cache?.set(key, refused);
  return refused;
}

const metadata = path => lstat(path).catch(() => undefined);

// No transcript contents. Compare only directory-entry metadata within a
// fixed budget, then check permissions along just the newest file's path.
async function latest(root) {
  let remaining = 2048, directories = 64, newest;
  async function visit(path, depth) {
    if (--directories < 0 || depth > 4) return;
    const directory = await opendir(path).catch(() => undefined);
    if (!directory) return;
    const children = [];
    for await (const entry of directory) {
      if (--remaining < 0) return;
      const child = join(path, entry.name);
      if (entry.isDirectory()) children.push(child);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const info = await metadata(child);
        if (info?.isFile() && (!newest || info.mtimeMs > newest.time)) newest = { path: child, time: info.mtimeMs };
      }
    }
    // Codex uses year/month/day folders. Visit recent dates first.
    for (const child of children.sort().reverse()) {
      if (remaining <= 0 || directories <= 0) break;
      await visit(child, depth + 1);
    }
  }
  await visit(root, 0);
  return newest?.path;
}

function argument(path, home) {
  const local = path.startsWith(home + '/');
  const name = local ? path.slice(home.length + 1) : path;
  if (local && /^[\w./-]+$/u.test(name)) return '~/' + name;
  return (local ? '~/' : '') + "'" + name.replaceAll("'", "'\\''") + "'";
}

// `hosted` leaves out what only local mode reads: the conversation files, and for Claude Code everything
// but the settings that the temporary task setup changes. Its plugin checks its own data folder.
export async function clientBlocked(client, { env = process.env, write, t }, { local = false, hosted = false, saving = false, sourceRoot,
  capture = true, handoff = false } = {}) {
  if (process.platform === 'win32' || hosted && client === 'claude' && !handoff) return false;
  const home = resolve(env.HOME || homedir());
  const codex = client === 'codex';
  const folder = sourceRoot ? dirname(sourceRoot) : resolve(codex ? env.CODEX_HOME || join(home, '.codex') :
    env.CLAUDE_CONFIG_DIR || join(home, '.claude'));
  if (sourceRoot && (resolve(sourceRoot) !== sourceRoot || sourceRoot === folder)) return false;
  const source = sourceRoot ?? join(folder, codex ? 'sessions' : 'projects');
  function report(path) {
    if (local && path === folder) write(t('local_client_directory_unsafe'));
    if (saving) write(t('client_not_saving', { client: codex ? 'Codex' : 'Claude Code' }));
    (write.literal ?? write)(t('client_writable', { path: argument(path, home) }));
    return true;
  }
  const paths = [folder];
  if (!codex && handoff) {
    const parent = env.CLAUDE_CONFIG_DIR ? folder : home;
    paths.push(parent, join(parent, '.claude.json'));
  }
  if (codex) paths.push(join(folder, 'config.toml'));
  if (capture) paths.push(join(folder, codex ? 'hooks.json' : 'settings.json'));
  if (capture && !hosted) paths.push(source);
  let hasSource = false;
  for (const path of paths) {
    const info = await metadata(path);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      if (path === folder) return false; // Leave symlinks to the existing type checks.
      continue;
    }
    if (clientWritable(path, info)) return report(path);
    if (path === source && info.isDirectory()) hasSource = true;
  }
  if (codex) {
    let refused;
    async function inspect(path) {
      const info = await metadata(path);
      if (info?.isFile() && (((info.mode & 0o020) && info.uid !== process.getuid()) || clientWritable(path, info))) refused ??= path;
    }
    await resolveCLI(env, inspect);
    // Codex can run a separate background server, with its own executable.
    const programs = [join(folder, 'packages/app-server-daemon/current/bin/codex')];
    for (const host of await observedHosts(join(folder, 'cairn/installation.json'))) programs.push(host.binaryPath);
    for (const program of programs) {
      const path = await realpath(program).catch(() => undefined);
      if (path) await inspect(path);
    }
    if (refused) return report(refused);
  }
  if (hasSource) {
    const chain = [];
    for (let path = await latest(source); path && path !== source; path = dirname(path)) chain.unshift(path);
    for (const path of chain) {
      const info = await metadata(path);
      if (info && !info.isSymbolicLink() && clientWritable(path, info)) return report(path);
    }
  }
  return false;
}
