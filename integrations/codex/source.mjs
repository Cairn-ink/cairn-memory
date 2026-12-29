import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
const readObservers=new AsyncLocalStorage();
export const withSourceReadObserver=(observer,work)=>readObservers.run(observer,work);

// The caller supplies the one authorized source on every invocation. No enumeration.
export async function openSource(path, onStat) {
  if (!['linux','darwin'].includes(process.platform)) throw new Error('source_platform_unverified');
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path ||
      path.length > 8192 || path.includes('\0')) throw new Error('invalid_source_path');
  return process.platform === 'darwin' ? openDarwin(path, onStat) : openLinux(path, onStat);
}

// Linux fd-relative traversal prevents a swapped parent from redirecting the read.
async function openLinux(path, onStat) {
  let parent = await open('/', constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const components = path.slice(1).split('/');
    for (let i=0; i<components.length; i++) {
      const last = i === components.length-1;
      const child = await open(`/proc/self/fd/${parent.fd}/${components[i]}`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
        (last ? 0 : constants.O_DIRECTORY));
      await parent.close(); parent = child;
    }
    const stat = await parent.stat();
    if (!stat.isFile() || (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        !Number.isSafeInteger(stat.size)) throw new Error('invalid_source_file');
    onStat?.(stat);
    return parent;
  } catch (error) { await parent.close(); throw error; }
}

const checkpoints=new AsyncLocalStorage();
// Trusted-code test scope only; no profile, hook input or CLI can supply it.
export const withSourceOpenCheckpoint=(checkpoint,work)=>checkpoints.run(checkpoint,work);
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const directory = stat => stat.isDirectory() && !stat.isSymbolicLink();
const changed = () => { throw new Error('source_changed'); };

// Without openat, post-verification is a series of separate lstat calls, not
// one atomic check. A concurrent process can still get a redirected fd past
// it by toggling one ancestor in at least three timed renames: symlink before
// the final open, original before checking that ancestor, symlink again before
// lstat of the final path, then restore. Such a process needs write access to
// the user's own directories (the same user or root) and could read transcripts
// directly anyway. The window does not cross a privilege boundary; it weakens
// only the Linux guarantee against an attacker swapping directories mid-open.
async function openDarwin(path, onStat) {
  const components = path.slice(1).split('/'), ancestors = [];
  let prefix = '/', file;
  try {
    for (let i = 0; i < components.length; i++) {
      const before = await lstat(prefix);
      if (!directory(before)) changed();
      const handle = await open(prefix, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
      ancestors.push({ path: prefix, handle, stat: before });
      const pinned = await handle.stat();
      if (!pinned.isDirectory() || !same(before, pinned)) changed();
      await checkpoints.getStore()?.('ancestor', { path: prefix, index: i });
      prefix = prefix === '/' ? '/' + components[i] : prefix + '/' + components[i];
    }
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        !Number.isSafeInteger(stat.size)) throw new Error('invalid_source_file');
    await checkpoints.getStore()?.('opened', { path });
    try {
      for (const ancestor of ancestors) {
        const current = await lstat(ancestor.path);
        if (!directory(current) || !same(current, ancestor.stat)) changed();
      }
      const current = await lstat(path);
      if (current.isSymbolicLink() || !current.isFile() || !same(current, stat)) changed();
    } catch { changed(); }
    onStat?.(stat);
    await Promise.all(ancestors.map(ancestor => ancestor.handle.close()));
    ancestors.length = 0;
    return file;
  } catch (error) {
    await Promise.allSettled([file, ...ancestors.map(ancestor => ancestor.handle)]
      .filter(Boolean).map(async handle => handle.close()));
    throw error;
  }
}

export async function readBytes(file,start,end) {
  readObservers.getStore()?.({start,end});
  const buffer = Buffer.alloc(end-start);
  let read = 0;
  while (read < buffer.length) {
    const result = await file.read(buffer,read,buffer.length-read,start+read);
    if (!result.bytesRead) throw new Error('source_changed');
    read += result.bytesRead;
  }
  return buffer;
}
