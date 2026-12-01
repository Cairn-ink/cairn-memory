import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SetupError } from './errors.mjs';
import { canonicalPath, ownedDirectory, readDescriptor, requireLocalLock, validPath } from './local-descriptor.mjs';
import { captureTargetFor, cutoverId } from './local-cutover-journal.mjs';
import { localCutoverExclusion } from './local-cutover-lease.mjs';
import { maintenanceFor } from './local-cutover-reclaim.mjs';
import { readActivation } from './local-cutover-retirement.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';

const { checkedPath, privateDirectory, privateRead, privateRemove, privateWrite, syncDirectory } = await cutoverImport('state');
const { stateLock } = await cutoverImport('lock');
const { entry, privateFile, privateLocation } = await cutoverImport('paths');
const { runDaemonCommand } = await cutoverImport('liveness');

const companionSuffixes = ['-wal', '-shm', '-journal'];
const captureClients = ['claude', 'codex'];
const quiescence = Object.freeze({
  admissionsClosed: true, writersStopped: true, readersDrained: true, oldHandlesClosed: true,
});
const refusalKeys = {
  sqlite_upgrade_quiescence_required: 'local_sqlite_v10_busy',
  sqlite_upgrade_busy: 'local_sqlite_v10_busy',
  sqlite_upgrade_unsafe_path: 'local_sqlite_v10_unsafe_path',
  sqlite_upgrade_foreign_store: 'local_sqlite_v10_store_refused',
  sqlite_upgrade_unknown_version: 'local_sqlite_v10_store_refused',
  sqlite_upgrade_backup_exists: 'local_sqlite_v10_backup_refused',
  sqlite_upgrade_backup_partial: 'local_sqlite_v10_backup_refused',
  sqlite_upgrade_backup_mismatch: 'local_sqlite_v10_backup_refused',
  sqlite_upgrade_foreign_fence: 'local_sqlite_v10_foreign_fence',
  sqlite_upgrade_io: 'local_sqlite_v10_io',
};
const text = value => JSON.stringify(value) + '\n';
const refusal = (code, path, reason) => new SetupError(refusalKeys[code], 2, { code, path, reason });
const busy = reason => refusal('sqlite_upgrade_busy', undefined, reason);
const unsafe = () => refusal('sqlite_upgrade_unsafe_path');
const foreign = () => refusal('sqlite_upgrade_foreign_store');

function targetIdentity(path) {
  if (privateLocation(path).path !== path) throw unsafe();
  const { dev, ino } = privateFile(path);
  return dev + ':' + ino;
}

function companionFingerprint(path) {
  return companionSuffixes.map(suffix => {
    const name = path + suffix;
    if (!entry(name)) return undefined;
    const { dev, ino, size, mtimeNs, ctimeNs } = privateFile(name);
    return [dev, ino, size, mtimeNs, ctimeNs];
  });
}

async function withCaptureLocks(root, work) {
  async function guard(index) {
    if (index === captureClients.length) return work();
    const directory = join(root, 'capture', captureClients[index]);
    if (!await ownedDirectory(directory, { missing: true, key: 'local_sqlite_v10_unsafe_path' })) return guard(index + 1);
    if (await canonicalPath(directory) !== directory) throw unsafe();
    return stateLock(join(directory, '.setup.lock'), () => guard(index + 1));
  }
  return guard(0);
}

async function drainDaemon(path) {
  async function run(action) {
    let output = '';
    try {
      const code = await runDaemonCommand([action, '--db', path], { write: line => { output += line; } });
      if (code !== 0) throw new Error();
      return process.platform === 'darwin' && output === 'daemon_platform\n' ? null : JSON.parse(output);
    } catch {
      throw busy('cutover_daemon_unavailable');
    }
  }
  const stop = await run('stop');
  if (process.platform === 'linux' ? stop?.still_running !== 0 : stop !== null) throw busy('cutover_daemon_busy');
  const status = await run('status');
  if (process.platform === 'linux' ?
    !Array.isArray(status?.daemons) || status.daemons.some(daemon => daemon?.running !== false) :
    status !== null) throw busy('cutover_daemon_busy');
}

function readJournal(raw, binding, backups, backupFor) {
  if (raw === undefined) return null;
  let journal;
  try { journal = JSON.parse(raw); }
  catch { throw refusal('sqlite_upgrade_backup_mismatch', backups); }
  if (!cutoverId(journal?.attempt) || !['intent', 'complete'].includes(journal.phase) ||
      raw !== text({ ...binding, attempt: journal.attempt, backupDirectory: backupFor(journal.attempt), phase: journal.phase })) {
    throw refusal('sqlite_upgrade_backup_mismatch', backups);
  }
  return journal;
}

export async function readLocalRepair(root, descriptor) {
  const maintenance = maintenanceFor(root, descriptor.migration.cutover.id);
  const fence = await privateRead(join(maintenance, 'repair.json'), { missing: true });
  const journal = await privateRead(join(maintenance, 'sqlite-v9-to-v10.json'), { missing: true });
  const intent = fence === undefined ? null : JSON.parse(fence);
  if (fence !== undefined && (!intent || typeof intent !== 'object')) throw new SetupError('local_recovery_required', 2);
  const upgradeFence = intent?.operation === 'sqlite-v9-to-v10';
  const pendingUpgrade = journal !== undefined && (upgradeFence || JSON.parse(journal)?.phase !== 'complete');
  return { fence, journal, engineSwitch: upgradeFence ? null : intent, upgradeFence, pendingUpgrade };
}

// The caller holds the installation lock across the upgrade and any subsequent
// consent or generation publication. An interrupted upgrade keeps its fence.
export async function upgradeLocalCardVectors(root, descriptor, { write, t }, { resumeOnly = false } = {}) {
  let backupDirectory;
  try {
    requireLocalLock(root);
    const { migration } = descriptor;
    const cutover = migration?.cutover;
    const installed = descriptor.state === 'installed' && descriptor.operation === null &&
      Object.values(descriptor.clients).some(Boolean);
    const detached = descriptor.state === 'uninstalled' && descriptor.operation === null ||
      descriptor.state === 'pending' && descriptor.operation?.kind === 'setup';
    if ((!installed && !detached) || migration?.state !== 'verified' ||
        cutover?.aborting !== false || cutover.reclaiming || !cutoverId(cutover.id) || !cutoverId(cutover.attemptId)) throw foreign();
    if (!validPath(root) || await canonicalPath(root) !== root) throw unsafe();
    const maintenance = maintenanceFor(root, cutover.id);
    if (!await ownedDirectory(maintenance, { missing: true, key: 'local_sqlite_v10_unsafe_path' }) ||
        await canonicalPath(maintenance) !== maintenance) throw unsafe();
    const path = captureTargetFor(cutover.sourcePath, cutover.attemptId);
    const expectedStoreId = cutover.source.storeId;
    const expectedDescriptor = await readDescriptor(root, { allowV2: true });
    if (!isDeepStrictEqual(expectedDescriptor, descriptor)) throw foreign();
    const receipt = await readActivation(maintenance, cutover);
    if (receipt?.phase !== 'active') throw foreign();
    async function assertAuthority() {
      if (!isDeepStrictEqual(await readDescriptor(root, { allowV2: true }), descriptor) ||
          !isDeepStrictEqual(await readActivation(maintenance, cutover), receipt) ||
          targetIdentity(path) !== receipt.target) throw foreign();
    }
    await assertAuthority();

    const fencePath = join(maintenance, 'repair.json');
    const journalPath = join(maintenance, 'sqlite-v9-to-v10.json');
    const backups = join(root, 'backups');
    const backupFor = attempt => join(backups, 'sqlite-v9-to-v10-' + cutover.id + '-' + attempt);
    const binding = { version: 1, activation: cutover.attemptId, storeId: expectedStoreId, target: receipt.target };
    const fence = text({ ...binding, operation: 'sqlite-v9-to-v10' });
    const priorFence = await privateRead(fencePath, { missing: true });
    if (priorFence !== undefined && priorFence !== fence && JSON.parse(priorFence)?.operation === 'sqlite-v9-to-v10') {
      throw new SetupError(refusalKeys.sqlite_upgrade_foreign_fence, 2, { fencePath });
    }
    const rawJournal = await privateRead(journalPath, { missing: true });
    let journal = readJournal(rawJournal, binding, backups, backupFor);
    const { inspectSqliteUpgradeStore, upgradeSqliteStore, verifySqliteUpgradeBackup } = await cutoverImport('upgrade');

    async function clearFence() {
      await assertAuthority();
      const current = await privateRead(fencePath, { missing: true });
      if (current === undefined) return;
      if (current !== fence) throw busy('cutover_repair_changed');
      await privateRemove(fencePath);
    }

    if (priorFence !== undefined && priorFence !== fence) {
      if ((!journal || journal.phase === 'complete') && inspectSqliteUpgradeStore({ path, expectedStoreId }) === 10) {
        return { version: 10 };
      }
      throw busy('cutover_repair_in_progress');
    }

    if (resumeOnly && !journal) {
      // A crash before recordIntent can leave the admission fence alone.
      await clearFence();
      await syncDirectory(maintenance);
      return;
    }

    if (journal?.phase === 'complete') {
      const version = inspectSqliteUpgradeStore({ path, expectedStoreId });
      if (version !== 10) throw foreign();
      if (priorFence === undefined) await assertAuthority();
      else {
        await clearFence();
        // If the unlink is lost after a crash, the durable receipt lets the
        // next rerun clear the same fence again.
        await syncDirectory(maintenance).catch(() => {});
      }
      return { version, backupDirectory: journal.backupDirectory };
    }

    const exclusion = localCutoverExclusion();
    let result;
    try {
      if (priorFence === undefined) await privateWrite(fencePath, fence);
      result = await withCaptureLocks(root, async () => {
        await drainDaemon(path);
        const before = companionFingerprint(path);
        await exclusion.withColdStoreLease(path, check => check());
        // The Linux lease also fences our writer. Release it before SQLite opens
        // and leave all managed admissions fenced across the handoff.
        await assertAuthority();
        if (!isDeepStrictEqual(companionFingerprint(path), before)) throw busy('cutover_companions_changed');

        const version = inspectSqliteUpgradeStore({ path, expectedStoreId });
        if (version === 10 && !journal) {
          await clearFence();
          await syncDirectory(maintenance);
          return { version };
        }
        if (journal) backupDirectory = journal.backupDirectory;
        const backupParent = await checkedPath(backups, { directory: true, missing: true });
        if (!backupParent && version === 10) throw refusal('sqlite_upgrade_backup_partial', backupDirectory);
        if (await canonicalPath(backups) !== backups) throw unsafe();
        if (version === 9) await privateDirectory(backups);
        async function recordIntent() {
          const attempt = randomUUID();
          backupDirectory = backupFor(attempt);
          journal = { ...binding, attempt, backupDirectory, phase: 'intent' };
          await privateWrite(journalPath, text(journal));
        }

        if (version === 9) {
          if (!journal) await recordIntent();
          const upgrade = async () => {
            await assertAuthority();
            return upgradeSqliteStore({ path, backupDirectory, expectedStoreId, quiescence });
          };
          try {
            await upgrade();
          } catch (error) {
            if (error.code !== 'sqlite_upgrade_backup_exists') throw error;
            verifySqliteUpgradeBackup({ backupDirectory, expectedStoreId });
            await recordIntent();
            await upgrade();
          }
        }
        verifySqliteUpgradeBackup({ backupDirectory, expectedStoreId });
        await assertAuthority();
        await privateWrite(journalPath, text({ ...journal, phase: 'complete' }));
        await clearFence();
        await syncDirectory(maintenance);
        return { version: 10, backupDirectory };
      });
    } catch (error) {
      if (priorFence === undefined && !journal) {
        // A live capture can hold its lock during a pre-intent refusal, but it
        // cannot change binding authority. The installation lock is still held.
        try {
          await clearFence();
          await syncDirectory(maintenance);
        } catch {
          // Preserve the original refusal if cleanup also fails.
        }
      }
      throw error;
    }
    if (result.backupDirectory) write.literal(t('local_sqlite_v10_backup_path', { path: result.backupDirectory }));
    return result;
  } catch (error) {
    if (error instanceof SetupError && Object.values(refusalKeys).includes(error.key)) throw error;
    const code = error.code ?? error.message;
    if (Object.hasOwn(refusalKeys, code)) throw refusal(code, backupDirectory);
    if (['state_busy', 'pid_namespace_unverified', 'cutover_platform', 'cutover_store_busy', 'cutover_busy',
      'cutover_lease_unavailable', 'cutover_lease_lost', 'cutover_exclusion_unavailable',
      'legacy_backup_stale'].includes(code)) throw busy(code);
    if (['legacy_unsafe_path', 'legacy_missing_file', 'cutover_activation_changed', 'state_symlink',
      'state_owner', 'state_permissions', 'invalid_state_type', 'invalid_state_path'].includes(code)) throw unsafe();
    throw refusal('sqlite_upgrade_io', backupDirectory, code);
  }
}
