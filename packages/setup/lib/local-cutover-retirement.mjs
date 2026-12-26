import { basename, dirname, join } from 'node:path';
import { cutoverRefusal as refuse, exchange, localCutoverExclusion, withColdStoreLease } from './local-cutover-lease.mjs';
import { parseStrictJSON, removeCutoverDirectory } from './local-descriptor.mjs';
import { captureTargetFor } from './local-cutover-journal.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';

const { privateList, privateRead, privateRemove, privateWrite, syncDirectory } = await cutoverImport('state');
const { assertPrivateDirectory, entry, pinColdFile, privateFile, privateLocation } = await cutoverImport('paths');

const phases = ['staging', 'exchanging', 'sealed', 'reclaimed', 'active'];
const pathFor = maintenance => join(maintenance, 'activation.json');
const retiredFor = ({ sourcePath, attemptId }) => join(dirname(sourcePath), '.cairn-retired-' + attemptId);
const tombstone = 'Cairn local store migrated. This path is retired.\n';
const inode = info => info && [info.dev, info.ino].join(':');
const fenceState = { privateList, privateRead, privateWrite };

// True while confirmation has not touched the stores: no activation target is
// published (it precedes every client switch), no retired copy exists, and the
// registered legacy path is still a store rather than the tombstone.
export function legacySourceRetained(cutover) {
  if (entry(captureTargetFor(cutover.sourcePath, cutover.attemptId)) || entry(retiredFor(cutover))) return false;
  const info = entry(cutover.sourcePath);
  return !!info?.isFile() && Number(info.size) !== Buffer.byteLength(tombstone);
}

export function assertPrivateCutoverSource(source, cutover, receipt) {
  if (privateLocation(source).path !== source) throw refuse('cutover_unsafe_path');
  const retired = receipt && retiredFor(cutover);
  // macOS can resume with the same private legacy inode linked at both names.
  if (receipt?.phase === 'exchanging' && process.platform === 'darwin') {
    const linked = entry(source);
    if (linked?.nlink === 2n && inode(linked) === receipt.source) {
      localCutoverExclusion().assertLinked(source, retired, receipt);
      return;
    }
  }
  const current = privateFile(source);
  // After exchange the registered name is a tombstone. Check the legacy
  // inode as long as it still exists, including before resuming its removal.
  if (receipt && inode(current) !== receipt.source &&
      (receipt.phase === 'exchanging' || receipt.phase === 'sealed' && entry(retired))) {
    if (inode(privateFile(retired)) !== receipt.source) throw refuse('cutover_activation_changed');
  }
}

export async function readActivation(maintenance, cutover) {
  const text = await privateRead(pathFor(maintenance), { missing: true });
  if (text === undefined) return null;
  const value = parseStrictJSON(text);
  if (Object.keys(value ?? {}).length !== (value?.automatic === true && value.phase !== 'active' ? 6 : 5) || value.version !== 1 ||
      value.attempt !== cutover.attemptId || !phases.includes(value.phase) ||
      !/^\d+:\d+$/u.test(value.source ?? '') ||
      (value.phase === 'staging' ? value.target !== null : !/^\d+:\d+$/u.test(value.target ?? ''))) {
    throw refuse('cutover_activation_changed');
  }
  // A disk can get another device number when the computer starts again. The
  // numbers of the files on it stay. Both stores are next to each other.
  const parent = entry(dirname(cutover.sourcePath));
  for (const name of ['source', 'target']) {
    if (parent && value[name]) value[name] = parent.dev + ':' + value[name].split(':')[1];
  }
  return value;
}

async function save(maintenance, receipt) {
  await privateWrite(pathFor(maintenance), JSON.stringify(receipt) + '\n');
}

export async function beginActivation(maintenance, cutover, automatic) {
  const file = pinColdFile(cutover.sourcePath);
  const receipt = { version: 1, attempt: cutover.attemptId, phase: 'staging', source: inode(file.stat), target: null };
  if (automatic) receipt.automatic = true;
  await save(maintenance, receipt);
  return receipt;
}

const cacheSuffixes = ['.raw-search', '.context-read-v1.sqlite', '.context-read-product-v1.1.sqlite'];
const companions = ['', '-wal', '-shm', '-journal'];

async function legacySiblingEntries(source, requireAbsent = false) {
  const parent = dirname(source), device = assertPrivateDirectory(parent).dev;
  const files = [], directories = [];
  async function collect(path, allowDirectory) {
    const info = entry(path);
    if (!info) return;
    if (requireAbsent || info.dev !== device) throw refuse('cutover_unsafe_artifact');
    if (allowDirectory && info.isDirectory()) {
      assertPrivateDirectory(path);
      for (const name of await privateList(path)) await collect(join(path, name), true);
      directories.push(path);
    } else files.push({ path, identity: inode(privateFile(path)) });
  }
  // The cold source proof has already ruled out an uncheckpointed journal.
  // These names may appear after the exchange while an old opener unwinds.
  for (const tail of companions.slice(1)) await collect(source + tail, false);
  for (const suffix of cacheSuffixes) {
    for (const tail of companions) await collect(source + suffix + tail, suffix === '.raw-search' && tail === '');
  }
  // Legacy sidecar creation may leave a private stage beside its final name.
  const names = await privateList(parent);
  for (const suffix of cacheSuffixes.slice(1)) {
    const prefix = '.' + basename(source) + suffix + '.cairn-create-';
    for (const name of names) {
      if (name.startsWith(prefix) && /^[1-9][0-9]*-[0-9a-f-]{36}(?:-wal|-shm|-journal)?$/u.test(name.slice(prefix.length))) {
        await collect(join(parent, name), false);
      }
    }
  }
  return { files, directories };
}

// Use the retirement inventory itself, including private creation stages.
// Reject a cache directory at its root, without descending into it.
export async function assertNoLegacySiblings(source) {
  if (entry(dirname(source))) await legacySiblingEntries(source, true);
}

async function removeLegacySiblings(source) {
  const { files, directories } = await legacySiblingEntries(source);
  for (const { path, identity } of files) {
    await withColdStoreLease(path, async assertLease => {
      if (inode(privateFile(path)) !== identity) throw refuse('cutover_unsafe_artifact');
      await assertLease();
      await privateRemove(path);
      await syncDirectory(dirname(path));
    });
  }
  for (const path of directories) {
    assertPrivateDirectory(path);
    await removeCutoverDirectory(path, names => names.length === 0);
    await syncDirectory(dirname(path));
  }
}

export async function assertTombstone(path) {
  if (privateFile(path).size !== BigInt(Buffer.byteLength(tombstone)) || await privateRead(path) !== tombstone) {
    throw refuse('cutover_activation_changed');
  }
}

async function recoverTombstoneLink(retired) {
  const published = entry(retired);
  if (published?.nlink !== 2n) return;
  const parent = dirname(retired), prefix = basename(retired) + '.tmp-';
  const matches = info => inode(info) === inode(published) && info.nlink === 2n &&
    info.ctimeNs === published.ctimeNs;
  const paths = (await privateList(parent))
    .filter(name => name.startsWith(prefix) &&
      /^[1-9]\d*-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(name.slice(prefix.length)))
    .map(name => join(parent, name));
  const temporary = paths.find(path => matches(entry(path)));
  // A killed exclusive publication may leave just its temporary hard link.
  if (!temporary || !published.isFile() || published.uid !== BigInt(process.getuid()) ||
      (published.mode & 0o7777n) !== 0o600n || published.size !== BigInt(Buffer.byteLength(tombstone)) ||
      await privateRead(retired) !== tombstone || !matches(entry(retired)) || !matches(entry(temporary))) {
    throw refuse('cutover_activation_changed');
  }
  await privateRemove(temporary);
  await syncDirectory(parent);
}

const assertCompanionsClosed = path => {
  if (['-wal', '-shm', '-journal'].some(suffix => entry(path + suffix))) {
    throw refuse('cutover_store_busy');
  }
};

export async function retireLegacy({ maintenance, cutover, receipt, targetIdentity, drain, reattest,
  proveRetired, onCheckpoint, fresh, beforeSeal }) {
  const source = cutover.sourcePath, retired = retiredFor(cutover), parent = dirname(source);
  if (basename(source).startsWith('.cairn-retired-')) throw refuse('cutover_unsafe_path');
  const advance = async (phase, state) => {
    if (phase === 'sealed') {
      if (fresh) await assertNoLegacySiblings(source);
      await beforeSeal?.();
    }
    // The daemon requires exactly five activation fields. Keep the marker
    // identity separately from the original SQLite inode in receipt.source.
    if (phase === 'active') {
      await assertTombstone(source);
      const path = join(maintenance, 'retired-marker.json');
      const { dev, ino } = privateFile(source);
      const record = disk => JSON.stringify({ attempt: cutover.attemptId, marker: disk + ':' + ino }) + '\n';
      if (!entry(path)) await privateWrite(path, record(dev), { exclusive: true });
      // An earlier try can have written it under another device number.
      const saved = await privateRead(path), [, disk] = /"marker":"(\d+):/u.exec(saved) ?? [];
      if (!disk || saved !== record(disk)) throw refuse('cutover_activation_changed');
      delete receipt.automatic;
    }
    receipt.phase = phase;
    await save(maintenance, receipt);
    await onCheckpoint(state, structuredClone(cutover));
  };
  if (receipt.phase === 'staging') {
    receipt.target = targetIdentity;
    await advance('exchanging', 'activation-retirement-planned');
  }
  if (receipt.target !== targetIdentity) throw refuse('cutover_target_changed');
  const exclusion = localCutoverExclusion();
  if (exclusion.retireLegacy) {
    await exclusion.retireLegacy({ source, retired, tombstone, receipt, drain, proveRetired,
      assertTombstone, assertSiblings: () => legacySiblingEntries(source, fresh), state: fenceState, syncDirectory, advance,
      notify: state => onCheckpoint(state, structuredClone(cutover)) });
  } else {
    await retireWithExchange();
  }
  if (receipt.phase === 'sealed') {
    if (!fresh) await removeLegacySiblings(source);
    await onCheckpoint('activation-caches-removed', structuredClone(cutover));
  }
  assertCompanionsClosed(source);
  return advance;

  async function retireWithExchange() {
    if (receipt.phase === 'exchanging' && inode(entry(source)) === receipt.source) {
      drain();
      await withColdStoreLease(source, async assertLease => {
        if (!entry(retired)) await privateWrite(retired, tombstone, { exclusive: true });
        else await recoverTombstoneLink(retired);
        await assertTombstone(retired);
        await reattest(assertLease);
        exchange(source, retired, receipt.source);
      });
      await syncDirectory(parent);
      await onCheckpoint('activation-source-exchanged', structuredClone(cutover));
    }
    await assertTombstone(source);
    if (receipt.phase === 'exchanging') {
      if (inode(privateFile(retired)) !== receipt.source) throw refuse('cutover_activation_changed');
      // A writer may have been waiting on the original inode. Re-prove that
      // all such handles closed and that the bytes still match the backup.
      await withColdStoreLease(retired, async assertLease => {
        await proveRetired(retired, assertLease);
        await legacySiblingEntries(source, fresh);
        await syncDirectory(parent);
        await advance('sealed', 'activation-legacy-sealed');
      });
    }
    if (receipt.phase === 'sealed' && entry(retired)) {
      await withColdStoreLease(retired, async assertLease => {
        if (inode(privateFile(retired)) !== receipt.source) throw refuse('cutover_activation_changed');
        await proveRetired(retired, assertLease);
        await privateRemove(retired);
        await syncDirectory(parent);
      });
      await onCheckpoint('activation-source-removed', structuredClone(cutover));
    }
  }
}

export async function abortRetirement(cutover, receipt, reclaim, notify) {
  if (!receipt) return reclaim();
  if (!['staging', 'exchanging'].includes(receipt.phase)) throw refuse('cutover_activation_confirmed');
  const source = cutover.sourcePath, retired = retiredFor(cutover);
  const exclusion = localCutoverExclusion();
  if (exclusion.abortRetirement) {
    return exclusion.abortRetirement({
      source, retired, tombstone, receipt, reclaim, assertTombstone, state: fenceState, syncDirectory, notify,
    });
  }
  if (inode(entry(source)) !== receipt.source) {
    if (receipt.phase !== 'exchanging' || inode(privateFile(retired)) !== receipt.source) throw refuse('cutover_activation_changed');
    await assertTombstone(source);
    assertCompanionsClosed(source);
    await withColdStoreLease(retired, async assertLease => {
      pinColdFile(retired).check();
      await reclaim();
      await assertLease();
      exchange(retired, source, receipt.source);
    });
  } else await reclaim();
  if (entry(retired)) {
    await recoverTombstoneLink(retired);
    await assertTombstone(retired);
    await privateRemove(retired);
  }
  await syncDirectory(dirname(source));
}
