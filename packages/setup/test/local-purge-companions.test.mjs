import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { captureTargetFor } from '../lib/local-cutover-journal.mjs';
import { withLocalLock } from '../lib/local-descriptor.mjs';
import { keptPaths, overlapsKept, readPurge, recordLegacyPurge } from '../lib/local-purge.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform) };
const file = (path, text = '') => writeFile(path, text, { mode: 0o600, flag: 'wx' });
const identity = async path => {
  const { dev, ino } = await lstat(path, { bigint: true });
  return dev + ':' + ino;
};

async function fixture(t, pending = false) {
  const { path: root } = createTestWorkspace(t);
  const data = join(root, 'data'), source = join(data, 'memory.sqlite'), attempt = randomUUID();
  const database = captureTargetFor(source, attempt), receipt = join(root, 'purged.json');
  await mkdir(data, { mode: 0o700 });
  await file(database, 'synthetic store');
  const id = await identity(database);
  const record = { version: 1, root: await identity(root), backups: [],
    stores: [{ source, attempt, files: [{ path: database, identity: id }], retained: null }],
    entries: [['data', await identity(data), [[basename(database), id]]]] };
  if (pending) record.pending = { id: randomUUID(), nonce: randomUUID() };
  await file(receipt, JSON.stringify(record));
  await readPurge(root, { clean: true });
  return { root, database, source, receipt };
}

for (const tails of [['-wal', '-shm'], ['-shm'], ['-wal']]) {
  test('retained store accepts and tracks ' + tails.join(' and '), supported, async t => {
    const { root, database, source, receipt } = await fixture(t);
    const original = await readFile(receipt);
    const paths = [database];
    for (const tail of tails) {
      await file(database + tail, tail === '-wal' ? '' : 'shared memory');
      paths.push(database + tail);
    }
    const clean = await readPurge(root, { clean: true });
    assert.deepEqual(keptPaths(clean), paths);
    for (const path of paths) assert.ok(await overlapsKept(clean, path));
    assert.deepEqual(await readFile(receipt), original);
    await withLocalLock(root, async () => recordLegacyPurge(root, await readPurge(root), source));
    const saved = JSON.parse(await readFile(receipt, 'utf8'));
    const expected = await Promise.all(paths.map(async path => ({ path, identity: await identity(path) })));
    assert.deepEqual(saved.stores[0].files, expected);
    assert.deepEqual(keptPaths(await readPurge(root, { clean: true })), paths);
    // The next program that only reads creates the same files again.
    await rename(paths[1], join(root, 'original'));
    await file(paths[1]);
    assert.deepEqual(keptPaths(await readPurge(root)), paths);
    if (paths[1].endsWith('-wal')) {
      await writeFile(paths[1], 'data');
      await assert.rejects(readPurge(root), { key: 'local_recovery_required' });
    }
  });
}

for (const [name, change] of [
  ['nonempty WAL', db => file(db + '-wal', 'data')],
  ['journal', db => file(db + '-journal')],
  ['symbolic link', db => symlink(db, db + '-shm')],
  ['hard link', db => link(db, db + '-wal')],
  ['replacement database', async db => { await rename(db, db + '.old'); await file(db); await file(db + '-wal'); }],
  ['orphan companion', async db => { await unlink(db); await file(db + '-shm'); }],
  ['unknown name', async db => { await file(db + '-wal'); await file(db + '-other'); }],
]) {
  test('retained store refuses ' + name, supported, async t => {
    const { root, database } = await fixture(t);
    await change(database);
    await assert.rejects(readPurge(root, { clean: true }), { key: 'local_recovery_required' });
  });
}

for (const tail of ['-wal', '-shm']) {
  test('pending purge refuses a new ' + tail, supported, async t => {
    const { root, database } = await fixture(t, true);
    await file(database + tail);
    await assert.rejects(readPurge(root), { key: 'local_recovery_required' });
  });
}
