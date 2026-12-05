import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { upgradeSqliteStore, verifySqliteUpgradeBackup } from '../../adapter-sqlite/src/schema/upgrade.mjs';
import { claude, confirm, installer, launch, legacyFixture, operator, prepare, providerFixture, readJSON, setup }
  from './local-cutover-fix-support.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const env = { OPENAI_API_KEY: providerFixture };
const agree = [...setup, '--agree-card-embeddings'];
const uninstall = ['uninstall', '--local', '--yes'];

function sqlite(path, work) {
  const db = new DatabaseSync(path);
  try { return work(db); }
  finally { db.close(); }
}
const version = path => sqlite(path, db => db.prepare('PRAGMA user_version').get().user_version);

async function active(t, layout) {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const { migration: { cutover } } = readJSON(join(f.root, 'installation.json'));
  const maintenance = join(f.root, '.cutover-' + cutover.id);
  const target = claude(f).args[2];
  assert.equal(version(target), 11);
  if (layout < 11) sqlite(target, db => {
    db.exec('DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance');
    if (layout === 9) db.exec('DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9');
    else db.exec('PRAGMA user_version = 10');
  });
  return { ...f, target, cutover, maintenance, fence: join(maintenance, 'repair.json'),
    backups: join(f.root, 'backups') };
}

const operation = (from, to) => `sqlite-v${from}-to-v${to}`;
const journal = (f, from, to) => join(f.maintenance, operation(from, to) + '.json');

function verified(f, from, to) {
  const receipt = readJSON(journal(f, from, to));
  assert.equal(receipt.phase, 'complete');
  assert.equal(receipt.backupDirectory, join(f.backups, operation(from, to) + '-' + f.cutover.id + '-' + receipt.attempt));
  const proof = verifySqliteUpgradeBackup({ backupDirectory: receipt.backupDirectory, expectedStoreId: f.cutover.source.storeId });
  assert.deepEqual([proof.from, proof.to], [from, to]);
  return receipt.backupDirectory;
}

function finish(f, from, output) {
  assert.equal(version(f.target), 11);
  assert.equal(existsSync(f.fence), false);
  const backups = from === 9 ? [verified(f, 9, 10), verified(f, 10, 11)] : [verified(f, 10, 11)];
  assert.deepEqual(output.split('\n').filter(line => line.startsWith('Verified SQLite v9 backup: ')),
    backups.map(path => 'Verified SQLite v9 backup: ' + path));
}

for (const layout of [9, 10]) {
  for (const detached of [false, true]) {
    test(`setup ${detached ? 'reattaches' : 'repairs'} a v${layout} store through v11`, supported, async t => {
      const f = await active(t, layout);
      if (detached) operator(f, uninstall);
      finish(f, layout, operator(f, layout === 9 ? agree : setup, { env }));
      assert.equal(existsSync(journal(f, 9, 10)), layout === 9);
    });
  }
}

test('setup resumes after a crash between the two upgrade steps', supported, async t => {
  const f = await active(t, 9);
  const firstJournal = journal(f, 9, 10);
  const state = new URL('../../../integrations/client/private-state.mjs', import.meta.url);
  const script = `
import { readFileSync } from 'node:fs';
import { withWriteObserver } from ${JSON.stringify(state.href)};
process.argv.splice(1, 0, ${JSON.stringify(installer)});
await withWriteObserver(({ path }) => {
  if (path === ${JSON.stringify(firstJournal)} && JSON.parse(readFileSync(path)).phase === 'complete') {
    process.kill(process.pid, 'SIGKILL');
  }
}, () => import(${JSON.stringify(new URL('../bin/memory.mjs', import.meta.url).href)}));
`;
  const crashed = launch(f, '--input-type=module', ['-e', script, '--', ...agree], { env });
  assert.equal(crashed.signal, 'SIGKILL', crashed.stdout + crashed.stderr);
  const lock = join(f.root, '.setup.lock');
  const { pid, child } = readJSON(lock);
  assert.equal(child, null);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  unlinkSync(lock);
  assert.equal(version(f.target), 10);
  assert.ok(existsSync(f.fence));
  assert.equal(existsSync(journal(f, 10, 11)), false);
  const completed = readFileSync(firstJournal);
  const backup = verified(f, 9, 10);

  finish(f, 10, operator(f, setup));
  assert.deepEqual(readFileSync(firstJournal), completed);
  assert.deepEqual(readdirSync(f.backups).filter(name => name.startsWith(operation(9, 10))),
    [backup.split('/').at(-1)]);
});

test('setup recognizes the completed v9-to-v10 journal from the previous installer', supported, async t => {
  const f = await active(t, 9);
  const attempt = f.cutover.attemptId;
  const backupDirectory = join(f.backups, operation(9, 10) + '-' + f.cutover.id + '-' + attempt);
  const storeId = f.cutover.source.storeId;
  mkdirSync(f.backups, { mode: 0o700, recursive: true });
  await upgradeSqliteStore({ path: f.target, backupDirectory, expectedStoreId: storeId,
    quiescence: { admissionsClosed: true, writersStopped: true, readersDrained: true, oldHandlesClosed: true } });
  const { target } = readJSON(join(f.maintenance, 'activation.json'));
  const receipt = JSON.stringify({ version: 1, activation: f.cutover.attemptId, storeId, target,
    attempt, backupDirectory, phase: 'complete' }) + '\n';
  const path = journal(f, 9, 10);
  writeFileSync(path, receipt, { mode: 0o600 });
  assert.equal(version(f.target), 10);

  finish(f, 10, operator(f, setup));
  assert.equal(readFileSync(path, 'utf8'), receipt);
  assert.deepEqual(readdirSync(f.backups).filter(name => name.startsWith(operation(9, 10))),
    [backupDirectory.split('/').at(-1)]);
});

test('setup preserves a foreign fence for an unknown SQLite upgrade step', supported, async t => {
  const f = await active(t, 11);
  const foreign = '{"operation":"sqlite-v11-to-v12"}\n';
  writeFileSync(f.fence, foreign, { mode: 0o600 });
  const output = operator(f, setup, { code: 2 });
  assert.match(output, /This SQLite upgrade is blocked by an unrecognized repair file/u);
  assert.equal(readFileSync(f.fence, 'utf8'), foreign);
  assert.equal(version(f.target), 11);
});

for (const packed of [false, true]) {
  test(`fresh v11 accepts explicit consent with ${packed ? 'packed' : 'checkout'} setup and takes no backup`, supported, async t => {
    const f = await active(t, 11);
    const backupList = () => existsSync(f.backups) ? readdirSync(f.backups).sort() : [];
    const before = backupList();
    let entry = installer;
    if (packed) {
      const npm = realpathSync(join(dirname(process.execPath), 'npm'));
      const setupPackage = fileURLToPath(new URL('../', import.meta.url));
      const pack = spawnSync(process.execPath, [npm, 'pack', '--offline', '--ignore-scripts', '--json',
        '--pack-destination', f.parent, setupPackage], { cwd: f.parent, env: { ...f.env,
        npm_config_cache: f.env.CAIRN_SETUP_NPM_CACHE }, encoding: 'utf8', timeout: 30_000 });
      assert.ifError(pack.error);
      assert.equal(pack.status, 0, pack.stderr);
      const [{ filename }] = JSON.parse(pack.stdout);
      const tar = spawnSync('tar', ['-xzf', join(f.parent, filename), '-C', f.parent],
        { encoding: 'utf8', timeout: 30_000 });
      assert.ifError(tar.error);
      assert.equal(tar.status, 0, tar.stderr);
      entry = join(f.parent, 'package', 'bin', 'memory.mjs');
    }
    const output = operator(f, agree, { entry, env });
    assert.doesNotMatch(output, /Verified SQLite v9 backup/u);
    assert.deepEqual(backupList(), before);
    assert.equal(existsSync(journal(f, 9, 10)), false);
    assert.equal(existsSync(journal(f, 10, 11)), false);
    assert.equal(existsSync(f.fence), false);
    assert.equal(readJSON(join(f.maintenance, 'provider-consent.json')).version, 2);
  });
}
