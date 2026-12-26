import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { SetupError } from './errors.mjs';
import { deletionPath } from './local-descriptor.mjs';
import { coreLocalEngine, coreLocalEngineIdPattern } from './local-engine-generation.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';

export const launcherPath = root => join(root, 'core-local.mjs');

// The npx installation can disappear. Embed the generation grammar and CLI
// location at write time, and resolve the active generation at every launch.
export const launcherSource = String.raw`// cairn-local-launcher v1
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let failure = 'cairn_local_launcher_unsafe';
try {
  const self = await realpath(fileURLToPath(import.meta.url));
  const root = dirname(self);
  const directory = await lstat(root);
  if (self !== join(root, 'core-local.mjs') || !directory.isDirectory() ||
      directory.uid !== process.getuid() || (directory.mode & 0o7777) !== 0o700) throw new Error();

  const file = await open(join(root, 'installation.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let descriptor;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o600 ||
        info.size > 65536) throw new Error();
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) throw new Error();
      offset += bytesRead;
    }
    descriptor = JSON.parse(bytes.toString('utf8'));
  } finally { await file.close(); }

  failure = 'cairn_local_not_active';
  const { migration, engine, ownerId, projectId } = descriptor;
  const id = migration?.targetEngineId, cutover = migration?.cutover;
  if (descriptor.version !== 'cairn-local-installation-v2' || descriptor.state !== 'installed' ||
      descriptor.operation !== null || migration?.state !== 'verified' ||
      cutover?.aborting !== false || Object.hasOwn(cutover, 'reclaiming') ||
      typeof id !== 'string' || !${coreLocalEngineIdPattern}.test(id) || engine?.id !== id) throw new Error();

  if (process.argv.length === 2) {
    const { sourcePath, attemptId } = cutover;
    if (typeof sourcePath !== 'string' || sourcePath !== descriptor.database?.path ||
        typeof attemptId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(attemptId) ||
        typeof ownerId !== 'string' || (projectId !== null && typeof projectId !== 'string')) throw new Error();
    const tag = createHash('sha256').update(sourcePath).digest('hex');
    const target = join(dirname(sourcePath), 'cairn-capture-' + tag + '-' + attemptId + '.sqlite');
    process.argv.push('--db', target, '--owner', ownerId);
    if (projectId !== null) process.argv.push('--project', projectId);
  }

  failure = 'cairn_local_engine_missing';
  const cli = join(root, 'engine', id, 'app', 'node_modules', '${coreLocalEngine.packageName}', '${coreLocalEngine.binPath}');
  if (!(await lstat(cli)).isFile() || await realpath(cli) !== cli) throw new Error();
  await import(pathToFileURL(cli).href);
} catch {
  process.stderr.write(failure + '\n');
  process.exitCode = 1;
}
`;

const conflict = () => new SetupError('local_recovery_required', 2);
const marker = maintenance => join(maintenance, 'launcher.json');

// Changing the mode or editing bytes in place retains ownership. Replacing
// the file, including reusing an inode after unlink, does not.
function identity(path) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid())) throw conflict();
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export async function checkLauncher(root, maintenance) {
  const { privateRead, checkedPath } = await cutoverImport('state');
  await checkedPath(maintenance, { directory: true });
  const text = await privateRead(marker(maintenance), { missing: true });
  const record = text === undefined ? [] : JSON.parse(text);
  if (!Array.isArray(record) || !record.length && text !== undefined || record.length > 2 ||
      record.some(id => typeof id !== 'string' || !/^\d+:\d+:\d+$/u.test(id))) throw conflict();
  const previous = identity(launcherPath(root));
  // The first number is the disk's. It can change when the computer starts again.
  const file = id => id.slice(id.indexOf(':'));
  if (previous && !record.some(id => file(id) === file(previous))) throw conflict();
  return previous;
}

export async function ensureLauncher(root, maintenance) {
  const { privateRead, privateWrite, syncDirectory } = await cutoverImport('state');
  const path = launcherPath(root);
  const previous = await checkLauncher(root, maintenance);
  if (previous) {
    const stat = lstatSync(path);
    if ((stat.mode & 0o7777) === 0o600 && stat.size === Buffer.byteLength(launcherSource) &&
        await privateRead(path) === launcherSource) return 'current';
  }
  const staged = join(maintenance, 'launcher-' + randomUUID() + '.tmp');
  await privateWrite(staged, launcherSource, { exclusive: true });
  const next = identity(staged);
  try {
    // Journal both identities before publication so an interrupted rewrite
    // recognizes exactly the old or the new file on the next repair.
    await privateWrite(marker(maintenance), JSON.stringify([previous, next].filter(Boolean)));
    if (!next || identity(staged) !== next || identity(path) !== previous) throw conflict();
    if (previous) renameSync(staged, path);
    else {
      linkSync(staged, path);
      unlinkSync(staged);
    }
    await syncDirectory(root);
    await privateWrite(marker(maintenance), JSON.stringify([next]));
    return 'written';
  } finally {
    if (next && identity(staged) === next) unlinkSync(staged);
  }
}

export async function removeLauncher(root, maintenance, databasePath) {
  const { privateRemove, syncDirectory } = await cutoverImport('state');
  const path = await deletionPath(root, 'core-local.mjs', { databasePath });
  if (await checkLauncher(root, maintenance)) {
    unlinkSync(path);
    await syncDirectory(root);
  }
  await privateRemove(marker(maintenance));
  await syncDirectory(maintenance);
}
