// Configuration removal is a separate, resumable phase after ordinary detach.
// Only descriptor-derived paths can be removed. Never open a retained store.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readdir, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { boundedJSON, canonicalPath, deletionPath, inside, legacyProvenanceFile, ownedDirectory,
  readDescriptor, requireLocalLock, validPath, validateDescriptor } from './local-descriptor.mjs';
import { captureTargetFor, cutoverId } from './local-cutover-journal.mjs';
import { retireCapturePreferences } from './local-capture.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';
import { shellArgument } from './output.mjs';
import { SetupError } from './errors.mjs';

const sqliteSuffixes = ['', '-wal', '-shm', '-journal'];
const recordName = 'purged.json';
const limit = 1024 * 1024;
const config = [legacyProvenanceFile, '.npmrc', 'installation.json'];
const captureDirs = ['capture', 'capture-usage'];
const fail = () => { throw new SetupError('local_recovery_required', 2); };
const check = ok => { if (!ok) fail(); };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const stat = path => lstat(path, { bigint: true }).catch(error => { if (error.code !== 'ENOENT') throw error; });
const identity = info => info.dev + ':' + info.ino;
const stamp = info => info && [identity(info), String(info.size), String(info.mtimeNs), String(info.mode)];
const names = async path => (await readdir(path)).sort();
const archive = (root, attempt) => join(root, '.retained-capture-' + attempt);
const quarantine = (path, nonce, index) => join(dirname(path), '.purging-' + nonce + '-' + index);

async function storeFiles(path, historical = false) {
  check(validPath(path) && await canonicalPath(path) === path);
  const files = [];
  for (const suffix of sqliteSuffixes) {
    const info = await stat(path + suffix);
    if (!info && (suffix || historical)) continue;
    check(info?.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid()));
    files.push({ path: path + suffix, identity: identity(info) });
  }
  return files;
}

async function directoryContents(path) {
  await ownedDirectory(path);
  const contents = [];
  for (const name of await names(path)) {
    const info = await stat(join(path, name));
    check(info?.isDirectory() || info?.isFile() && info.nlink === 1n);
    contents.push([name, identity(info)]);
  }
  return contents;
}

async function backups(root) {
  const directory = join(root, 'backups'), result = [];
  if (await ownedDirectory(directory, { missing: true })) {
    for (const name of await names(directory)) {
      const path = join(directory, name);
      result.push({ path, identity: identity(await stat(path)), contents: await directoryContents(path) });
    }
  }
  return result;
}

// A killed privateWrite or abandoned-lock recovery can leave these siblings.
// Ignore only the private single-link files. Never remove them by pattern.
const writeArtifact = /^(?:purged\.json\.tmp-[1-9]\d*-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|\.setup\.lock\.abandoned-[a-f0-9]{24})$/u;

// The saving choice can change after a purge. Check it, but do not record it.
const choiceName = 'capture-settings.json';

// Compare all other top-level entries and the managed directory listings. A name
// that looks like a store, generation or archive never grants an exemption.
async function inventory(root, omit = []) {
  const result = [];
  for (const name of await names(root)) {
    if (name === '.setup.lock' || name === recordName || omit.includes(name)) continue;
    check(!name.startsWith('.cutover-') && !name.startsWith('.purging-'));
    const path = join(root, name), info = await stat(path);
    check(info?.isDirectory() || info?.isFile() && info.nlink === 1n);
    if (name === choiceName || writeArtifact.test(name)) {
      check(info.isFile() && info.uid === BigInt(process.getuid()) && (info.mode & 0o7777n) === 0o600n);
      continue;
    }
    const contents = info.isDirectory() ? await directoryContents(path) : stamp(info);
    result.push([name, identity(info), contents]);
  }
  return result;
}

// Only recorded data may disappear. Compare the remaining names AND
// identities, including companions even when their database is gone.
// A program that only read the kept database can leave a new, empty log and a
// new index file beside it. Nothing else may be added or replaced.
async function historicalFiles(path, recorded, missing, added) {
  const current = await storeFiles(path, true);
  for (const file of recorded) {
    check(sqliteSuffixes.some(suffix => file.path === path + suffix));
    if (!current.some(item => item.path === file.path)) missing.add(file.path);
  }
  for (const file of current) {
    const old = recorded.find(item => item.path === file.path);
    if (old?.identity === file.identity) continue;
    const info = await stat(file.path);
    check(current[0].path === path && info && identity(info) === file.identity &&
      (file.path === path + '-shm' || file.path === path + '-wal' && info.size === 0n));
    if (old) missing.add(file.path);
    added.set(file.path, file.identity);
  }
  check(equal(recorded.filter(file => !missing.has(file.path)), current.filter(file => !added.has(file.path))));
  return current;
}

async function remainingBackups(root, recorded, missing) {
  const current = await backups(root);
  const present = new Set(current.map(item => item.path));
  for (const item of recorded) {
    check(dirname(item.path) === join(root, 'backups'));
    if (!present.has(item.path)) missing.add(item.path);
  }
  check(equal(recorded.filter(item => !missing.has(item.path)), current));
  return current;
}

// A disk can get another device number when the computer starts again. The numbers of
// the files on it stay. The database and the backups can be on disks of their own.
async function withCurrentDisks(record, root) {
  const disks = new Map(), files = [...record.stores.flatMap(store => store.files), ...record.legacy ?? [], ...record.backups];
  const children = (folder, contents) => contents.filter(Array.isArray).map(([name, id]) => [id, join(folder, name)]);
  const known = [[record.root, root], ...(record.entries ?? []).flatMap(([name, id, contents]) =>
    [[id, join(root, name)], ...children(join(root, name), contents)]),
  ...files.flatMap(({ path, identity, contents = [] }) => [[identity, path], ...children(path, contents)])];
  // The folder tells the disk of a file only when no file of that disk is left.
  for (const [id, path] of [...known, ...known.map(([id, path]) => [id, dirname(path)])]) {
    const [disk] = id.split(':'), info = await stat(path);
    if (info && !disks.has(disk)) disks.set(disk, String(info.dev));
  }
  // A list begins with the name of a file, which can look like an identity. A stamp begins with the identity.
  const current = value => {
    if (Array.isArray(value)) {
      const named = typeof value[0] === 'string' && !(value.length === 4 && /^\d+$/u.test(value[1]));
      return named ? [value[0], ...value.slice(1).map(current)] : value.map(current);
    }
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, current(item)]));
    const [, disk, file] = typeof value === 'string' && /^(\d+)(:\d+)$/u.exec(value) || [];
    return disks.has(disk) ? disks.get(disk) + file : value;
  };
  return current(record);
}

export async function readPurge(root, { clean = false, detach = false } = {}) {
  const path = join(root, recordName);
  if (!await stat(path)) return;
  try {
    let record = await boundedJSON(path, limit, { privateFile: true });
    // A normal detach needs only the pending-operation fence.
    if (detach && !record?.pending) return;
    check(record?.version === 1 && Array.isArray(record.stores) && record.stores.length && Array.isArray(record.backups));
    record = await withCurrentDisks(record, root);
    check(record.root === identity(await stat(root)));
    const missing = new Set(), added = new Map();
    for (const store of record.stores) {
      check(cutoverId(store.attempt) && validPath(store.source) &&
        (!inside(root, store.source) || store.source === join(root, 'data/memory.sqlite')));
      const path = captureTargetFor(store.source, store.attempt);
      if (record.pending) check(equal(store.files, await storeFiles(path, store !== record.stores.at(-1))));
      else store.files = await historicalFiles(path, store.files, missing, added);
      if (store.retained) {
        check(store.retained === archive(root, store.attempt));
        if (!record.pending && !await stat(store.retained)) {
          missing.add(store.retained);
          store.retained = null;
        }
      }
    }
    if (record.pending) {
      check(cutoverId(record.pending.nonce) && cutoverId(record.pending.id));
    } else if (clean) {
      record.backups = await remainingBackups(root, record.backups, missing);
      const legacy = record.legacy?.[0]?.path;
      if (legacy) record.legacy = await historicalFiles(legacy, record.legacy, missing, added);
      for (const store of record.stores) {
        if (store.source !== legacy) {
          for (const suffix of sqliteSuffixes) check(!await stat(store.source + suffix));
        }
      }
      const expected = [];
      for (const entry of record.entries) {
        const [name, id, contents] = entry, dir = join(root, name);
        if (missing.has(dir)) continue;
        if (name === 'data' || name === 'backups') {
          const remaining = contents.filter(([child]) => !missing.has(join(dir, child)));
          for (const [path, id] of added) if (dirname(path) === dir) remaining.push([basename(path), id]);
          remaining.sort(([a], [b]) => a < b ? -1 : 1);
          if (!remaining.length && contents.length && !await stat(dir)) continue;
          expected.push([name, id, remaining]);
        } else expected.push(entry);
      }
      check(equal(expected, await inventory(root)));
      // Status lists survivors. Setup must also protect names absent since purge.
      return { ...record, missingPaths: [...missing] };
    }
    return record;
  } catch { fail(); }
}

export function keptPaths(record) {
  return record.stores.flatMap(store => store.files.map(file => file.path)).concat((record.legacy ?? []).map(file => file.path))
    .concat(record.backups.map(item => item.path), record.stores.flatMap(store => store.retained ? [store.retained] : []));
}

export async function overlapsKept(record, database) {
  const protectedPaths = new Set([...keptPaths(record), ...record.missingPaths]);
  for (const suffix of sqliteSuffixes) {
    const path = database + suffix;
    if (protectedPaths.has(path) || suffix && protectedPaths.has(await canonicalPath(path))) return true;
  }
  return false;
}

export function showKept(record, { write, t }) {
  const paths = keptPaths(record);
  if (!paths.length) return;
  const storePresent = record.stores.some(store =>
    store.files.some(file => file.path === captureTargetFor(store.source, store.attempt)));
  write(t(storePresent ? 'local_data_kept' : 'local_purge_remaining'));
  for (const path of paths) write.literal(shellArgument(path));
}

async function save(root, record) {
  const { privateWrite } = await cutoverImport('state');
  const bytes = JSON.stringify(record) + '\n';
  check(Buffer.byteLength(bytes) <= limit);
  await privateWrite(join(root, recordName), bytes);
}

// A subsequent legacy uninstall retains its own data in place. Refresh
// the inventory before removing the last config file, so a retry can still
// rely on the v1 descriptor up to that point.
export async function recordLegacyPurge(root, record, database) {
  requireLocalLock(root);
  record.backups = await remainingBackups(root, record.backups, new Set());
  record.legacy = await stat(database) ? await storeFiles(database) : [];
  record.entries = await inventory(root, ['installation.json']);
  await save(root, record);
}

export async function confirmedInstallation(root, descriptor) {
  try {
    const { migration } = descriptor;
    check(descriptor.state !== 'pending' && migration.state === 'verified' &&
      !migration.cutover.aborting && !migration.cutover.reclaiming);
    const { installedCutoverState } = await import('./local-cutover-command.mjs');
    const state = await installedCutoverState(root, descriptor);
    const { readLocalRepair } = await import('./local-card-vector-upgrade.mjs');
    const repair = await readLocalRepair(root, descriptor);
    if (state.target && repair.fence === undefined && !repair.pendingUpgrade) return state;
  } catch { /* Unproven state must keep its recovery records. */ }
  fail();
}

async function maintenanceFiles(path) {
  const { assertReclaimedMaintenance } = await import('./local-cutover-reclaim.mjs');
  const authorized = await assertReclaimedMaintenance(path);
  return Promise.all(authorized.sort().map(async name => [name, stamp(await stat(join(path, name)))]));
}

async function captureSources(root, descriptor) {
  const result = [];
  for (const name of captureDirs) {
    const path = join(root, name);
    if (!await ownedDirectory(path, { missing: true })) continue;
    for (const child of await names(path)) {
      if (name === 'capture') {
        check(['claude', 'codex'].includes(child));
        const directory = join(path, child);
        await ownedDirectory(directory);
        const legacy = await boundedJSON(join(directory, 'installation.json'), 65536, { privateFile: true });
        check(legacy.phase === 'disabled' && legacy.request?.installationDirectory === directory &&
          legacy.request.databasePath === descriptor.database.path);
      } else {
        check(child === 'local-setup-budget.json');
        const budget = await boundedJSON(join(path, child), 65536, { privateFile: true });
        check(budget.storeId === descriptor.migration.cutover.source.storeId && budget.namespace?.ownerId === descriptor.ownerId);
      }
    }
    result.push([name, identity(await stat(path)), await directoryContents(path)]);
  }
  return result;
}

async function plan(root, descriptor, databasePath) {
  const { maintenance, cutover, target } = await confirmedInstallation(root, descriptor);
  check(target === databasePath);
  const { assertTombstone, readActivation } = await import('./local-cutover-retirement.mjs');
  const { pinColdFile } = await cutoverImport('paths');
  const options = { purge: true, databasePath, cutover };
  await deletionPath(root, basename(maintenance), options);
  const marker = await deletionPath(root, cutover.sourcePath, options);
  const pinned = pinColdFile(marker);
  const receipt = await readActivation(maintenance, cutover);
  check(pinned.path === marker && receipt?.phase === 'active' && receipt.source !== identity(pinned.stat));
  await assertTombstone(marker);
  const proof = join(maintenance, 'retired-marker.json');
  if (await stat(proof)) {
    const saved = await boundedJSON(proof, 1024, { privateFile: true });
    check(saved.attempt === cutover.attemptId && /^\d+:\d+$/u.test(saved.marker) && saved.marker.split(':')[1] === String(pinned.stat.ino));
  }
  const files = [];
  for (const name of config) {
    const path = await deletionPath(root, name, options);
    files.push(stamp(await stat(path)) ?? null);
  }
  // Do not turn orphaned attempts or unrelated serving stores into clean
  // leftovers simply by observing them during the purge.
  const previous = await readPurge(root);
  const allowed = new Set([...(previous ? keptPaths(previous) : []), ...(await storeFiles(target)).map(file => file.path)]);
  for (const name of await names(root)) {
    if (name.startsWith('.cutover-')) check(name === basename(maintenance));
    if (name.startsWith('.retained-capture-')) check(allowed.has(join(root, name)));
  }
  const data = join(root, 'data');
  if (await ownedDirectory(data, { missing: true })) {
    for (const name of await names(data)) {
      const file = join(data, name);
      if (name.startsWith('cairn-capture-') || name === 'memory.sqlite') check(file === marker || allowed.has(file));
    }
  }
  const captures = await captureSources(root, descriptor);
  check(!await stat(archive(root, cutover.attemptId)));
  const listing = await maintenanceFiles(maintenance);
  pinned.check();
  return { id: cutover.id, maintenance: identity(await stat(maintenance)), listing,
    marker: stamp(pinned.stat), files, captures };
}

export async function prepareActivePurge(root, descriptor, target) {
  try {
    const before = await plan(root, descriptor, target);
    const previous = await readPurge(root);
    check(!previous?.pending);
    const keptBackups = await backups(root);
    return async context => {
      try {
        const pending = await plan(root, descriptor, target);
        // Detach removes the owned launcher and republishes installation.json.
        before.listing = before.listing.filter(([name]) => name !== 'launcher.json');
        check(!await stat(join(root, 'core-local.mjs')));
        before.files[2] = pending.files[2];
        check(equal(before, pending) && equal(descriptor, await readDescriptor(root, { allowV2: true })));
        const { attemptId: attempt, sourcePath: source } = descriptor.migration.cutover;
        const store = { source, attempt, files: await storeFiles(target),
          retained: pending.captures.length ? archive(root, attempt) : null };
        check(equal(previous, await readPurge(root)) && equal(keptBackups, await backups(root)));
        const record = { version: 1, root: identity(await stat(root)), stores: [...(previous?.stores ?? []), store],
          backups: keptBackups, pending: { ...pending, nonce: randomUUID() } };
        await retireCapturePreferences(root, descriptor);
        // Preflight the remaining directory types and the finished record
        // size before the first destructive step.
        record.entries = await inventory(root, [...config, ...captureDirs, '.cutover-' + pending.id]);
        // Project the final data listing now. A retry must never silently
        // adopt a new file added while the purge was interrupted.
        const data = record.entries.find(entry => entry[0] === 'data');
        if (data && dirname(source) === join(root, 'data')) {
          data[2] = data[2].filter(([name]) => name !== basename(source));
        }
        await save(root, record);
        return await finishPurge(root, record, context);
      } catch { fail(); }
    };
  } catch { fail(); }
}

// Quarantine must move the public name atomically. A link followed by
// unlink at that name could unlink a concurrent restore. Use the platform's
// exclusive rename for both files and directories, with no replacing fallback.
function moveExclusive(from, to) {
  const result = spawnSync('/usr/bin/python3', ['-I', '-c', `
import ctypes, os, signal, sys
libc = ctypes.CDLL(None, use_errno=True)
if sys.platform == 'linux' and libc.prctl(1, signal.SIGKILL, 0, 0, 0):
    sys.exit(1)
if os.getppid() != int(sys.argv[3]):
    sys.exit(1)
src, dst = map(os.fsencode, sys.argv[1:3])
if sys.platform == 'linux':
    sys.exit(libc.renameat2(-100, src, -100, dst, 1))  # RENAME_NOREPLACE
if sys.platform == 'darwin':
    sys.exit(libc.renamex_np(src, dst, 4))  # RENAME_EXCL
sys.exit(1)
`, from, to, String(process.pid)], { env: {}, stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL' });
  check(result.status === 0);
}

async function restore(moved, path) {
  if ((await stat(moved))?.isDirectory()) return moveExclusive(moved, path);
  // EEXIST leaves both names in place for recovery.
  await link(moved, path);
  await unlink(moved);
}

async function moveChecked(from, to, verify) {
  moveExclusive(from, to);
  try {
    await verify(to);
    check(!await stat(from));
  } catch (error) {
    // Never overwrite a second concurrent restore.
    await restore(to, from);
    throw error;
  }
  const { syncDirectory } = await cutoverImport('state');
  await syncDirectory(dirname(from));
  if (dirname(to) !== dirname(from)) await syncDirectory(dirname(to));
}

async function retainCapture(root, store, captures) {
  const path = store.retained;
  if (!path) return;
  if (!await ownedDirectory(path, { missing: true })) await mkdir(path, { mode: 0o700 });
  for (const [name, id, listing] of captures) {
    check(captureDirs.includes(name));
    const from = join(root, name), to = join(path, name);
    const verify = async dir => check(identity(await stat(dir)) === id && equal(await directoryContents(dir), listing));
    if (await stat(from)) await moveChecked(from, to, verify);
    else await verify(to);
  }
  check(equal(await names(path), captures.map(([name]) => name)));
}

async function removeConfig(path, moved, verify, remove) {
  if (await stat(path)) await moveChecked(path, moved, dir => verify(dir, false));
  else if (!await stat(moved)) return; // Already removed on a previous run.
  let verified;
  try { verified = await verify(moved, true); }
  catch (error) {
    await restore(moved, path);
    throw error;
  }
  // Once removal starts, an I/O failure must leave the remaining suffix
  // in quarantine. Restoring half a listing would fail the initial check.
  await remove(moved, verified);
  const { syncDirectory } = await cutoverImport('state');
  await syncDirectory(dirname(path));
}

export async function finishPurge(root, record, { write, t }) {
  requireLocalLock(root);
  try {
    check(equal(record, await readPurge(root)) && equal(record.backups, await backups(root)));
    const { pending } = record, store = record.stores.at(-1);
    const { nonce, files, listing } = pending;
    const descriptorPath = join(root, 'installation.json');
    const movedDescriptor = quarantine(descriptorPath, nonce, 4);
    const original = await stat(descriptorPath);
    if (original || await stat(movedDescriptor)) {
      const path = original ? descriptorPath : movedDescriptor;
      check(equal(stamp(await stat(path)), files[2]));
      const descriptor = validateDescriptor(await boundedJSON(path, 65536, { privateFile: true }), root);
      const cutover = descriptor.migration?.cutover;
      check(descriptor.state === 'uninstalled' && cutover?.id === pending.id &&
        cutover.attemptId === store.attempt && cutover.sourcePath === store.source);
      const options = { purge: true, cutover, databasePath: store.files[0].path };
      const removed = (path, marker = false) => {
        write(t(marker ? 'local_removed_marker' : 'local_uninstall_receipt'));
        write.literal(shellArgument(path));
      };
      await retainCapture(root, store, pending.captures);
      const maintenance = await deletionPath(root, '.cutover-' + cutover.id, options);
      if (listing.some(([name]) => name === 'provider-consent.json')) write(t('local_provider_withdraw_in_flight'));
      await removeConfig(maintenance, quarantine(maintenance, nonce, 0), async (dir, resumed) => {
        check(identity(await stat(dir)) === pending.maintenance);
        const current = await maintenanceFiles(dir);
        // A crash while deleting leaves exactly a suffix of the authorized list.
        check(equal(current, resumed ? listing.slice(listing.length - current.length) : listing));
        return current;
      }, async (dir, verified) => {
        for (const [name, expected] of verified) {
          const child = join(dir, name);
          if (!equal(stamp(await stat(child)), expected)) {
            await restore(dir, maintenance);
            fail();
          }
          await unlink(child);
        }
        try { await rmdir(dir); }
        catch (error) {
          if (error.code === 'ENOTEMPTY') await restore(dir, maintenance);
          throw error;
        }
      });
      removed(maintenance);
      const marker = await deletionPath(root, cutover.sourcePath, options);
      const { assertTombstone } = await import('./local-cutover-retirement.mjs');
      const { privateLocation, pinColdFile } = await cutoverImport('paths');
      check(privateLocation(marker).path === marker);
      await removeConfig(marker, quarantine(marker, nonce, 1), async path => {
        const pinned = pinColdFile(path);
        check(equal(stamp(pinned.stat), pending.marker));
        await assertTombstone(path);
        pinned.check();
        for (const tail of ['-wal', '-shm', '-journal']) check(!await stat(marker + tail));
      }, path => unlink(path));
      removed(marker, true);
      for (const [index, name] of config.entries()) {
        const file = await deletionPath(root, name, options);
        if (!files[index]) { check(!await stat(file)); continue; }
        await removeConfig(file, quarantine(file, nonce, index + 2), async path => {
          check(equal(stamp(await stat(path)), files[index]));
        }, path => unlink(path));
        removed(file);
      }
    }
    check(!await stat(store.source) && equal(record.backups, await backups(root)));
    for (const name of config) check(!await stat(join(root, name)));
    for (const name of captureDirs) check(!await stat(join(root, name)));
    const entries = await inventory(root);
    const retained = store.retained && basename(store.retained);
    check(equal(record.entries, entries.filter(([name]) => name !== retained)));
    if (retained) {
      const archived = entries.find(([name]) => name === retained);
      check(equal(archived?.[2], pending.captures.map(([name, id]) => [name, id])));
    }
    record.entries = entries;
    delete record.pending;
    await save(root, record);
    write(t('local_uninstall_done'));
    showKept(record, { write, t });
    return 0;
  } catch (error) {
    if (!['EIO', 'ENOSPC', 'EINTR', 'EBUSY'].includes(error.code)) fail();
    write(t('local_purge_interrupted'));
    write.literal('npx @cairn-ink/memory uninstall --local --yes --purge-config');
    return 2;
  }
}
