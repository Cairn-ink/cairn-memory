// Owner-only local state. Only ENOENT means absence; never follow symlinks.
import { constants } from "node:fs";
import { lstatSync, realpathSync, openSync, fstatSync, readFileSync, closeSync, readdirSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, mkdir, open, link, rename, unlink, realpath, readdir } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, basename, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

// A deterministic test seam at durable state writes; inert outside its async scope.
const writeObservers = new AsyncLocalStorage();
// Restrict the host-container exception to one explicitly scoped state file.
const hostStateFiles = new AsyncLocalStorage();
export const withHostStateFile = (path, work) => hostStateFiles.run(path, work);
export const withWriteObserver = (observer, work) => writeObservers.run(observer, work);
export async function notifyWrite(path, kind = "write") {
  await writeObservers.getStore()?.({ path, kind });
}

// Windows has no owner-only modes. What Codex needs there relies on the permissions of the person's own folder instead,
// as other programs on Windows do. This turns the rule on for the whole process: from then on every private path has to
// lie below that folder, after links are resolved, and the folder has to be on a drive of this computer. Off without this call.
let personal;
export function trustPersonalFolder(folder) {
  if (process.platform !== "win32") return undefined;
  const real = realpathSync.native(folder ?? userInfo().homedir);
  if (!/^[a-z]:\\[^\\]/iu.test(real)) throw new Error("personal_folder_unsupported");
  return personal = real;
}
export const trustsPersonalFolder = () => personal !== undefined;
// Both sides come from the system in its own spelling, so they are compared as they are.
export const inPersonalFolder = (canonical) => personal !== undefined && canonical.startsWith(personal + "\\");
export const leadsIntoPersonalFolder = async (path) => inPersonalFolder(await realpath(path));
const allows = (canonical, info, modes) => personal === undefined ? modes(info.mode) : inPersonalFolder(canonical);
const nativeSync = (path) => personal === undefined ? realpathSync(path) : realpathSync.native(path);
// A file that somebody reads at this moment cannot be replaced there, and one that is being replaced cannot be opened.
const inUse = (error) => personal !== undefined && ["EPERM", "EACCES", "EBUSY"].includes(error.code);
async function untilFree(work, milliseconds = 1500) {
  for (const end = performance.now() + milliseconds; ; await new Promise((done) => setTimeout(done, 15))) {
    try { return await work(); }
    catch (error) { if (!inUse(error) || performance.now() >= end) throw error; }
  }
}

// History-free Windows standalone must retain 0.1.1 behavior (codex-client.md,
// CX-2 resolved permission rules). Native Windows cannot enforce POSIX 0600 modes;
// portable reads are limited to standalone creator/publication files. Pairing stays
// unsupported there, and all coordination/binding paths retain strict checks.
export async function checkedPath(
  path,
  { directory = false, missing = false, portable = false } = {},
) {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error("invalid_state_path");
  // Ancestors belong to the host/user (for example macOS /var or ~/.claude).
  // Canonicalize them; only the Cairn-owned leaf must not be a symlink.
  let canonical;
  let info;
  try {
    canonical = join(await realpath(dirname(path)), basename(path));
    info = await lstat(canonical);
  } catch (error) {
    if (missing && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error("state_symlink");
  if (directory ? !info.isDirectory() : !info.isFile()) {
    throw new Error("invalid_state_type");
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error("state_owner");
  }
  if (
    !(portable && process.platform === "win32") &&
    !allows(canonical, info, (mode) => (mode & 0o777) === (directory ? 0o700 : 0o600))
  ) {
    throw new Error("state_permissions");
  }
  return info;
}

// Plugin data roots are host-managed containers. Their authority files and
// locks remain owner-only; the container may be readable or a host profile alias.
export async function hostDirectory(path, { create = true } = {}) {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error("invalid_state_path");
  let canonical, info;
  try { canonical = await realpath(path); info = await lstat(canonical); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!create) {
      await hostDirectory(dirname(path), { create: false });
      return undefined;
    }
    await mkdir(path, { recursive: true, mode: 0o700 });
    await notifyWrite(path, "directory");
    canonical = await realpath(path); info = await lstat(canonical);
  }
  if (!info.isDirectory()) throw new Error("invalid_state_type");
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("state_owner");
  if (!allows(canonical, info, (mode) => (mode & 0o022) === 0)) throw new Error("state_permissions");
  return canonical;
}

// One canonical path per configured host root and process. The gate, its
// authority files and local state use this pin; the configured spelling is only
// re-checked, so a retargeted symlink fails closed instead of switching roots.
const rootPins = new Map();
async function canonicalPath(path) {
  // A missing root is created later below its canonical parent.
  const tail = [];
  for (let existing = path; ; existing = dirname(existing)) {
    try { return join(await realpath(existing), ...tail); }
    catch (error) {
      if (error.code !== "ENOENT" || dirname(existing) === existing) throw error;
      tail.unshift(basename(existing));
    }
  }
}
export async function canonicalHostRoot(path) {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error("invalid_state_path");
  if (!rootPins.has(path)) {
    const canonical = await canonicalPath(path);
    if (!rootPins.has(path)) rootPins.set(path, canonical);
  }
  return rootPins.get(path);
}
// Synchronous, so a holder can re-check between its last await and its start
// or commit. Both the pin and the configured path must still name the pin.
export function sameCanonicalRoot(root, configured = root) {
  try { return nativeSync(root) === root && nativeSync(configured) === root; }
  catch { return false; }
}

export async function privateDirectory(path) {
  if (!(await checkedPath(path, { directory: true, missing: true }))) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await notifyWrite(path, "directory");
  }
  await checkedPath(path, { directory: true });
}
// Listing and pruning stay inside the owner-only private-state boundary.
export async function privateList(path, { missing = false } = {}) {
  if (!(await checkedPath(path, { directory: true, missing }))) return undefined;
  return readdir(path);
}
export async function privateRemove(path) {
  try {
    if (await checkedPath(path, { missing: true })) await unlink(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
// The file that a path named, and the file that opening it gave. On new Windows
// versions, Node 22.12 to 22.16 and 24.0 to 24.1 report device 0 for every path.
export function sameFile(named, opened) {
  return named.ino === opened.ino && (named.dev === opened.dev || (process.platform === "win32" && named.dev === 0));
}
export async function privateRead(path, { missing = false, portable = false } = {}) {
  // Atomic metadata replacement can race the read-only discovery preceding a
  // setup lock. Retry a changed inode, but never relax ownership or permissions.
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = await checkedPath(path, { missing, portable });
    if (!before) return undefined;
    let file, canonical;
    try {
      canonical = join(await realpath(dirname(path)), basename(path));
      await untilFree(async () => {
        file = await open(
          canonical,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
      });
    } catch (error) {
      if (missing && error.code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const after = await file.stat();
      if (!sameFile(before, after)) continue;
      if (
        !after.isFile() ||
        (typeof process.getuid === "function" && after.uid !== process.getuid()) ||
        (!(portable && process.platform === "win32") && !allows(canonical, after, (mode) => (mode & 0o777) === 0o600))
      )
        throw new Error("state_changed");
      if (after.size > 64 * 1024) throw new Error("state_too_large");
      return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  }
  throw new Error("state_changed");
}
// The final hosted admission cannot yield after reading publication authority.
// These synchronous readers have the same private metadata boundary as the
// asynchronous readers. They are used only for content-free pause records.
function checkedPathSync(path, { directory = false, missing = false } = {}) {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error("invalid_state_path");
  let canonical, info;
  try {
    canonical = join(nativeSync(dirname(path)), basename(path));
    info = lstatSync(canonical);
  } catch (error) {
    if (missing && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error("state_symlink");
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error("invalid_state_type");
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("state_owner");
  if (!allows(canonical, info, (mode) => (mode & 0o777) === (directory ? 0o700 : 0o600))) throw new Error("state_permissions");
  return { canonical, info };
}
export function privateReadSync(path, { missing = false } = {}) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = checkedPathSync(path, { missing });
    if (!before) return undefined;
    let file;
    try { file = openSync(before.canonical, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) {
      if (missing && error.code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const after = fstatSync(file);
      if (!sameFile(before.info, after)) continue;
      if (!after.isFile() || (typeof process.getuid === "function" && after.uid !== process.getuid()) ||
          !allows(before.canonical, after, (mode) => (mode & 0o777) === 0o600)) throw new Error("state_changed");
      if (after.size > 64 * 1024) throw new Error("state_too_large");
      return readFileSync(file, "utf8");
    } finally { closeSync(file); }
  }
  throw new Error("state_changed");
}
export function privateListSync(path, { missing = false } = {}) {
  const entry = checkedPathSync(path, { directory: true, missing });
  return entry ? readdirSync(entry.canonical) : undefined;
}
export async function syncDirectory(path) {
  if (personal !== undefined) return; // Windows does not offer it.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export async function privateWrite(
  path,
  bytes,
  { exclusive = false, checkpoint = async () => {}, hostParent = false } = {},
) {
  hostParent ||= hostStateFiles.getStore() === path;
  const parent = hostParent ? await hostDirectory(dirname(path)) : dirname(path);
  // Root authority is written only through the canonical root, never an alias
  // that a later retarget could point at another root's files.
  if (hostParent && parent !== dirname(path)) throw new Error("state_path_changed");
  if (!hostParent) await privateDirectory(parent);
  await checkedPath(path, { missing: true });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await checkpoint("temporary-written");
    if (exclusive) {
      try {
        await link(temporary, path);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    } else await untilFree(() => rename(temporary, path));
    await syncDirectory(parent);
    await checkpoint("published");
    await notifyWrite(path);
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

// All private-entry probes preserve uncertainty. Callers decide policy from facts.
export async function probeEntry(
  path,
  { read = () => lstat(path), controlledParent = false } = {},
) {
  try {
    const value = await read();
    return value === undefined ? { state: "absent" } : { state: "present", value };
  } catch (error) {
    if (error.code === "ENOENT") return { state: "absent" };
    if (error.code === "ENOTDIR" && controlledParent) return { state: "absent" };
    return { state: "unknown", code: error.code ?? error.message, error };
  }
}
