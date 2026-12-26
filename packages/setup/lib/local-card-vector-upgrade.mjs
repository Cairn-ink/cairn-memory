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
const upgradeOperation = value => typeof value === 'string' && /^sqlite-v.*-to-v.*$/su.test(value);
const operationFor = ({ from, to }) => `sqlite-v${from}-to-v${to}`;
const quiescence = Object.freeze({
  admissionsClosed: true, writersStopped: true, readersDrained: true, oldHandlesClosed: true,
});
const refusalKeys = {
  sqlite_upgrade_quiescence_required: 'local_sqlite_upgrade_busy',
  sqlite_upgrade_busy: 'local_sqlite_upgrade_busy',
  sqlite_upgrade_unsafe_path: 'local_sqlite_upgrade_unsafe_path',
  sqlite_upgrade_foreign_store: 'local_sqlite_upgrade_store_refused',
  sqlite_upgrade_unknown_version: 'local_sqlite_upgrade_store_refused',
  sqlite_upgrade_store_newer: 'local_sqlite_upgrade_store_newer',
  sqlite_upgrade_backup_exists: 'local_sqlite_upgrade_backup_refused',
  sqlite_upgrade_backup_partial: 'local_sqlite_upgrade_backup_refused',
  sqlite_upgrade_backup_mismatch: 'local_sqlite_upgrade_backup_refused',
  sqlite_upgrade_foreign_fence: 'local_sqlite_upgrade_foreign_fence',
  sqlite_upgrade_hot_journal: 'local_sqlite_upgrade_io',
  sqlite_upgrade_io: 'local_sqlite_upgrade_io',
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
    if (!await ownedDirectory(directory, { missing: true, key: 'local_sqlite_upgrade_unsafe_path' })) return guard(index + 1);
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

// The disk can have another device number since the record was written: the computer started again.
const currentDisk = (raw, target) => raw?.replace(/"target":"\d+(:\d+)"/u, (recorded, file) =>
  target.endsWith(file) ? '"target":' + JSON.stringify(target) : recorded);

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
  const { sqliteUpgradeSteps } = await cutoverImport('upgrade');
  const journals = await Promise.all(sqliteUpgradeSteps.map(step =>
    privateRead(join(maintenance, operationFor(step) + '.json'), { missing: true })));
  const intent = fence === undefined ? null : JSON.parse(fence);
  if (fence !== undefined && (!intent || typeof intent !== 'object')) throw new SetupError('local_recovery_required', 2);
  const upgradeFence = upgradeOperation(intent?.operation);
  const pendingUpgrade = journals.some(raw => raw !== undefined &&
    (upgradeFence || JSON.parse(raw)?.phase !== 'complete'));
  return { fence, journal: JSON.stringify(journals), engineSwitch: upgradeFence ? null : intent, upgradeFence, pendingUpgrade };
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
    if (!await ownedDirectory(maintenance, { missing: true, key: 'local_sqlite_upgrade_unsafe_path' }) ||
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
    const backups = join(root, 'backups');
    const binding = { version: 1, activation: cutover.attemptId, storeId: expectedStoreId, target: receipt.target };
    const { inspectSqliteUpgradeStore, recoverSqliteUpgradeJournal, upgradeSqliteStore, verifySqliteUpgradeBackup,
      SQLITE_PHYSICAL_VERSION, sqliteUpgradeSteps, vectorlessVersion } = await cutoverImport('upgrade');
    const steps = sqliteUpgradeSteps.map(step => {
      const operation = operationFor(step);
      return { ...step, fence: text({ ...binding, operation }), journalPath: join(maintenance, operation + '.json'),
        backupFor: attempt => join(backups, operation + '-' + cutover.id + '-' + attempt) };
    });
    const priorFence = await privateRead(fencePath, { missing: true });
    const knownFence = currentDisk(priorFence, receipt.target);
    const ownedFence = steps.some(step => step.fence === knownFence);
    if (priorFence !== undefined && !ownedFence && upgradeOperation(JSON.parse(priorFence)?.operation)) {
      throw new SetupError(refusalKeys.sqlite_upgrade_foreign_fence, 2, { fencePath });
    }
    for (const step of steps) {
      const raw = await privateRead(step.journalPath, { missing: true });
      step.journal = readJournal(currentDisk(raw, receipt.target), binding, backups, step.backupFor);
    }
    const intents = steps.filter(step => step.journal?.phase === 'intent');
    const interrupted = intents.length === 1 && intents[0].fence === knownFence ? intents[0] : undefined;

    let fence = ownedFence ? priorFence : undefined;
    const checkFence = async () => {
      if (await privateRead(fencePath, { missing: true }) !== fence) throw busy('cutover_repair_changed');
    };
    async function setFence(step) {
      await assertAuthority();
      await checkFence();
      if (fence === step.fence) return;
      fence = step.fence;
      await privateWrite(fencePath, fence);
    }
    async function clearFence() {
      await assertAuthority();
      await checkFence();
      if (fence !== undefined) {
        await privateRemove(fencePath);
        await syncDirectory(maintenance);
      }
    }

    const inspect = () => inspectSqliteUpgradeStore({ path, expectedStoreId });
    function inspectOrDeferRecovery() {
      try { return inspect(); }
      catch (error) {
        if (error.code !== 'sqlite_upgrade_hot_journal' || !interrupted) throw error;
        return undefined;
      }
    }
    async function checkBackupParent(required) {
      const backupParent = await checkedPath(backups, { directory: true, missing: true });
      if (!backupParent && required) throw refusal('sqlite_upgrade_backup_partial', backupDirectory);
      if (await canonicalPath(backups) !== backups) throw unsafe();
    }
    function verifyBackup({ from, to }) {
      const proof = verifySqliteUpgradeBackup({ backupDirectory, expectedStoreId });
      if (proof.from !== from || proof.to !== to) throw refusal('sqlite_upgrade_backup_mismatch', backupDirectory);
    }
    async function verifyCompletedBackups() {
      for (const step of steps) {
        if (step.journal?.phase !== 'complete') continue;
        backupDirectory = step.journal.backupDirectory;
        await checkBackupParent(true);
        verifyBackup(step);
      }
    }
    function outcome(version) {
      const first = steps.find(step => step.journal?.phase === 'complete');
      return first ? { version, backupDirectory: first.journal.backupDirectory } : { version };
    }
    function nextStep(version) {
      for (const { from, to, journal } of steps) {
        if (journal?.phase === 'complete' && version < to) throw foreign();
        if (journal?.phase === 'intent' && version !== from && version !== to) throw foreign();
      }
      return steps.find(step => step.journal?.phase === 'intent' || step.from === version);
    }

    let version = inspectOrDeferRecovery();
    let step = version === undefined ? interrupted : nextStep(version);
    if (priorFence !== undefined && !ownedFence) {
      if (!step && version === SQLITE_PHYSICAL_VERSION) return outcome(version);
      throw busy('cutover_repair_in_progress');
    }
    if (!step || (resumeOnly && version === vectorlessVersion && !step.journal)) {
      await clearFence();
      return outcome(version);
    }

    let preserveFence = ownedFence || intents.length !== 0;
    try {
      await setFence(step);
      await withCaptureLocks(root, async () => {
        await drainDaemon(path);
        const before = companionFingerprint(path);
        await localCutoverExclusion().withColdStoreLease(path, check => check());
        // Release the Linux lease for SQLite while managed admissions and
        // capture setup remain fenced across all steps.
        await assertAuthority();
        if (!isDeepStrictEqual(companionFingerprint(path), before)) throw busy('cutover_companions_changed');
        version = inspectOrDeferRecovery();
        // As root, SQLite resets the journal's owner on every open, which moves its ctime.
        const inspected = companionFingerprint(path);
        await verifyCompletedBackups();
        if (version === undefined) {
          const { from, to, journal } = interrupted;
          backupDirectory = journal.backupDirectory;
          await checkBackupParent(true);
          await assertAuthority();
          await checkFence();
          if (!isDeepStrictEqual(companionFingerprint(path), inspected)) throw busy('cutover_companions_changed');
          recoverSqliteUpgradeJournal({ path, backupDirectory, expectedStoreId, from, to, quiescence });
          version = inspect();
        }
        for (step = nextStep(version); step; step = nextStep(version)) {
          const { from, to, backupFor, journalPath } = step;
          await setFence(step);
          backupDirectory = step.journal?.backupDirectory;
          await checkBackupParent(version === to);
          async function recordIntent() {
            const attempt = randomUUID();
            backupDirectory = backupFor(attempt);
            step.journal = { ...binding, attempt, backupDirectory, phase: 'intent' };
            preserveFence = true;
            await privateWrite(journalPath, text(step.journal));
          }
          if (version === from) {
            await privateDirectory(backups);
            if (!step.journal) await recordIntent();
            const upgrade = async () => {
              await assertAuthority();
              await checkFence();
              const result = await upgradeSqliteStore({ path, backupDirectory, expectedStoreId, quiescence });
              if (result.from !== from || result.to !== to) throw foreign();
            };
            try { await upgrade(); }
            catch (error) {
              if (error.code !== 'sqlite_upgrade_backup_exists') throw error;
              verifyBackup(step);
              await recordIntent();
              await upgrade();
            }
          }
          verifyBackup(step);
          await assertAuthority();
          await checkFence();
          step.journal = { ...step.journal, phase: 'complete' };
          await privateWrite(journalPath, text(step.journal));
          write.literal(t('local_sqlite_upgrade_backup_path', { path: backupDirectory }));
          version = to;
        }
        if (version !== SQLITE_PHYSICAL_VERSION) throw foreign();
        await clearFence();
      });
    } catch (error) {
      if (!preserveFence) {
        // A pre-intent refusal can release our fence even when capture is busy.
        try { await clearFence(); }
        catch { /* Preserve the original refusal if cleanup also fails. */ }
      }
      throw error;
    }
    return outcome(version);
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
