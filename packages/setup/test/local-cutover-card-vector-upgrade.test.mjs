import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync,
  statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { verifiedOwner } from '../../../adapters/mcp/local-daemon-liveness.mjs';
import { runtimeDirectory } from '../../../adapters/mcp/local-daemon-state.mjs';
import { withWriteObserver } from '../../../integrations/client/private-state.mjs';
import { stateLock } from '../../../integrations/client/state-lock.mjs';
import { withStdio } from '../../../packaging/test/fixtures/local-host-wire-replay.mjs';
import { verifySqliteUpgradeBackup } from '../../adapter-sqlite/src/schema/upgrade.mjs';
import { upgradeLocalCardVectors } from '../lib/local-card-vector-upgrade.mjs';
import { readDescriptor, withLocalLock } from '../lib/local-descriptor.mjs';
import { translator } from '../lib/messages.mjs';
import { terminalWriter } from '../lib/output.mjs';
import { claude, confirm, launch, legacyFixture, linux, operator, prepare,
  providerFixture, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const marker = 'Synthetic obsidian records survive a local store upgrade.';
const query = { query: 'obsidian', types: ['memory'], intent: 'current' };
const cardQuery = { ...query, types: ['card'] };

function sqlite(path, work) {
  const db = new DatabaseSync(path);
  try { return work(db); }
  finally { db.close(); }
}

const version = path => sqlite(path, db => db.prepare('PRAGMA user_version').get().user_version);
const toV9 = path => sqlite(path, db => db.exec('DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9'));

function active(f) {
  const descriptor = readJSON(join(f.root, 'installation.json'));
  const { id, source } = descriptor.migration.cutover;
  const maintenance = join(f.root, '.cutover-' + id);
  return Object.assign(f, { descriptor, target: claude(f).args[2], expectedStoreId: source.storeId,
    maintenance, fence: join(maintenance, 'repair.json'), journal: join(maintenance, 'sqlite-v9-to-v10.json') });
}

async function installedV9(t, options) {
  const f = await legacyFixture(t, options);
  operator(f, prepare);
  operator(f, confirm);
  active(f);
  assert.equal(version(f.target), 10);
  toV9(f.target);
  return f;
}

function directUpgrade(f, lines = [], lang = 'en') {
  return withLocalLock(f.root, async () => upgradeLocalCardVectors(f.root,
    await readDescriptor(f.root, { allowV2: true }), { t: translator(lang), write: terminalWriter(line => lines.push(line)) }));
}

const descriptorURL = new URL('../lib/local-descriptor.mjs', import.meta.url).href;
const upgradeURL = new URL('../lib/local-card-vector-upgrade.mjs', import.meta.url).href;
const messagesURL = new URL('../lib/messages.mjs', import.meta.url).href;
const driver = `
import { DatabaseSync } from 'node:sqlite';
import { readDescriptor, withLocalLock } from ${JSON.stringify(descriptorURL)};
import { upgradeLocalCardVectors } from ${JSON.stringify(upgradeURL)};
import { translator } from ${JSON.stringify(messagesURL)};
const [root, fault] = process.argv.slice(1);
if (fault) {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'COMMIT') throw new Error('synthetic I/O fault');
    return exec.call(this, sql);
  };
}
try {
  await withLocalLock(root, async () => upgradeLocalCardVectors(root, await readDescriptor(root, { allowV2: true }),
    { t: translator('en'), write: { literal: line => console.log(line) } }));
} catch (error) {
  console.log(JSON.stringify({ key: error.key, ...error.params }));
  process.exitCode = error.code;
}
`;

function assertRefusal(f, key, code, fault = '') {
  const result = launch(f, '--input-type=module', ['-e', driver, f.root, fault]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const row = JSON.parse(result.stdout);
  assert.equal(row.key, 'local_sqlite_v10_' + key);
  assert.equal(row.code, 'sqlite_upgrade_' + code);
  return row;
}

function assertVerified(f, directory) {
  assert.equal(verifySqliteUpgradeBackup({ backupDirectory: directory, expectedStoreId: f.expectedStoreId }).from, 9);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(directory).sort(), ['proof.json', 'store.sqlite']);
  assert.equal(version(join(directory, 'store.sqlite')), 9);
  assert.equal(version(f.target), 10);
  assert.equal(existsSync(f.fence), false);
  assert.equal(readJSON(f.journal).phase, 'complete');
}

function withInstalledMcp(f, work, { keyed = false } = {}) {
  const { args: [entry, ...args] } = claude(f);
  const providerTrace = join(f.parent, 'unexpected-provider-send');
  const preload = join(f.parent, 'direct-fixture.mjs');
  writeFileSync(preload, `
import { appendFileSync } from 'node:fs';
${keyed ? 'process.env.OPENAI_API_KEY = ' + JSON.stringify(providerFixture) + ';' : ''}
globalThis.fetch = () => {
  appendFileSync(${JSON.stringify(providerTrace)}, 'unexpected call\\n');
  throw new Error('unexpected fixture provider send');
};
`);
  const call = async (request, name, args) => {
    const reply = await request('tools/call', { name, arguments: args });
    assert.equal(reply.error, undefined, JSON.stringify(reply));
    const body = JSON.parse(reply.result.content[0].text);
    assert.equal(body.ok, true, JSON.stringify(body));
    return body.value;
  };
  return withStdio('--import', [preload, entry, ...args], f.parent,
    request => work(request, (name, input) => call(request, name, input))).finally(() => {
    assert.equal(existsSync(providerTrace), false);
  });
}

test('packed setup upgrades an installed v9, verifies and prints the English backup, and preserves existing tools', supported, async t => {
  const { withUpgradeInstallers } = await import('../../../tools/testing/local-cutover-upgrade.qualification.mjs');
  await withUpgradeInstallers(async ({ baseline, candidate, testClients }) => {
    const f = testClients('v10-coordinator');
    unlinkSync(join(f.environment.PATH, 'codex'));
    f.run(baseline, [...setup, '--client', 'claude', '--owner', 'synthetic-owner', '--project', 'synthetic-project']);
    f.run(candidate, prepare);
    f.run(candidate, confirm);
    active(f);
    t.after(() => { assert.equal(existsSync(f.parent), false); });
    const local = name => import(pathToFileURL(join(candidate, 'lib', name + '.mjs')));
    const { readDescriptor, withLocalLock } = await local('local-descriptor');
    const { upgradeLocalCardVectors } = await local('local-card-vector-upgrade');
    const lines = [];
    const upgrade = () => withLocalLock(f.root, async () => upgradeLocalCardVectors(f.root,
      await readDescriptor(f.root, { allowV2: true }), { t: translator('en'), write: terminalWriter(line => lines.push(line)) }));
    assert.deepEqual(await upgrade(), { version: 10 });
    assert.deepEqual(lines, []);
    assert.equal(existsSync(f.journal), false);

    const inode = statSync(f.target, { bigint: true }).ino;
    toV9(f.target);
    const before = await withInstalledMcp(f, async (request, call) => {
      const { memory } = await call('remember_memory', { content: marker });
      return { tools: await request('tools/list'), memoryId: memory.id };
    });
    const { ownerId: owner, projectId: project } = f.descriptor;
    const consent = join(f.maintenance, 'provider-consent.json');
    const v2 = JSON.stringify({ version: 2, owner, project, profile: 'openai-baseline-v2' }) + '\n';
    writeFileSync(consent, v2, { mode: 0o600 });
    // Existing setup continues to serve v9, even with a valid v2 receipt.
    f.run(candidate, setup);
    assert.equal(version(f.target), 9);
    const result = await upgrade();
    assert.equal(result.version, 10);
    assert.deepEqual(lines, ['Verified SQLite v9 backup: ' + result.backupDirectory]);
    assertVerified(f, result.backupDirectory);
    assert.equal(statSync(f.target, { bigint: true }).ino, inode);
    assert.equal(readFileSync(consent, 'utf8'), v2);
    await withInstalledMcp(f, async (request, call) => {
      assert.deepEqual(await request('tools/list'), before.tools);
      const found = await call('find_memory_candidates', query);
      assert.ok(found.items.some(item => item.ref.memoryId === before.memoryId));
      const context = await call('read_memory_context', query);
      assert.match(JSON.stringify(context.items), /obsidian records/u);
      assert.deepEqual((await call('find_memory_candidates', cardQuery)).items, []);
      assert.deepEqual((await call('read_memory_context', cardQuery)).items, []);
    }, { keyed: true });
  });
});

test('Chinese backup output is literal and a rerun retains the original receipt, backup and store bytes', supported, async t => {
  const f = await installedV9(t);
  const output = [];
  const first = await directUpgrade(f, output, 'zh');
  assertVerified(f, first.backupDirectory);
  const bytes = readFileSync(f.target), receipt = readFileSync(f.journal);
  assert.deepEqual(await directUpgrade(f, output, 'zh'), first);
  assert.deepEqual(output, Array(2).fill('已驗證的 SQLite v9 備份：' + first.backupDirectory));
  assert.deepEqual(readFileSync(f.target), bytes);
  assert.deepEqual(readFileSync(f.journal), receipt);
  assert.deepEqual(readdirSync(dirname(first.backupDirectory)), [first.backupDirectory.split('/').at(-1)]);
});

test('an interrupted intent stays fenced for MCP, Raw and capture, then resumes at the same directory', supported, async t => {
  const f = await installedV9(t, { capture: true });
  const { args: [entry, ...args] } = claude(f);
  const { generation } = readJSON(join(f.maintenance, 'capture-claude.json'));
  const hooks = join(f.root, 'capture/claude', 'core-' + generation);
  const captureDir = dirname(entry);
  const { withCaptureBinding } = await import(pathToFileURL(join(captureDir, 'capture-binding.mjs')));
  const admitted = () => withCaptureBinding(hooks, join(captureDir, 'capture-cli.mjs'), new AbortController().signal, () => true);
  assert.equal(await admitted(), true);
  await assert.rejects(withWriteObserver(({ path }) => {
    if (path === f.journal) throw new Error('synthetic interruption after intent');
  }, () => directUpgrade(f)), { key: 'local_sqlite_v10_io', code: 2 });
  const { backupDirectory, phase } = readJSON(f.journal);
  assert.equal(phase, 'intent');
  assert.equal(version(f.target), 9);
  assert.equal(existsSync(backupDirectory), false);
  assert.ok(existsSync(f.fence));
  assert.equal(launch(f, entry, args).status, 1);
  assert.equal(launch(f, entry, ['raw', 'list', ...args]).status, 1);
  await assert.rejects(admitted(), { reason: 'authority_changed' });
  await stateLock(join(dirname(hooks), '.setup.lock'), async () => {
    assertRefusal(f, 'busy', 'busy');
    assert.ok(existsSync(f.fence));
  });
  assert.equal((await directUpgrade(f)).backupDirectory, backupDirectory);
  assertVerified(f, backupDirectory);
  assert.equal(await admitted(), true);
});

for (const committed of [false, true]) {
  test(`an interruption ${committed ? 'after commit' : 'after backup publication'} resumes with the correct backup`, supported, async t => {
    const f = await installedV9(t);
    const original = DatabaseSync.prototype.exec;
    let reached = false;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql !== 'COMMIT') return original.call(this, sql);
      reached = true;
      if (committed) original.call(this, sql);
      throw new Error('synthetic interruption in adapter commit');
    };
    try { await assert.rejects(directUpgrade(f), { key: 'local_sqlite_v10_io', code: 2 }); }
    finally { DatabaseSync.prototype.exec = original; }
    assert.equal(reached, true);
    const pending = readJSON(f.journal);
    const oldProof = readFileSync(join(pending.backupDirectory, 'proof.json'));
    assert.equal(pending.phase, 'intent');
    assert.equal(version(f.target), committed ? 10 : 9);
    assert.ok(existsSync(f.fence));
    const output = [];
    const { backupDirectory } = await directUpgrade(f, output);
    assert.equal(backupDirectory === pending.backupDirectory, committed);
    assert.deepEqual(readFileSync(join(pending.backupDirectory, 'proof.json')), oldProof);
    assert.deepEqual(output, ['Verified SQLite v9 backup: ' + backupDirectory]);
    assertVerified(f, backupDirectory);
  });
}

test('the cold-file proof refuses an installed direct MCP with an open SQLite handle', supported, async t => {
  const f = await installedV9(t);
  await withInstalledMcp(f, async (_request, call) => {
    await call('find_memory_candidates', query);
    assertRefusal(f, 'busy', 'busy');
    assert.equal(existsSync(f.journal), false);
    assert.equal(existsSync(f.fence), false);
  });
  assert.equal(version(f.target), 9);
});

test('physical-store daemon stop refuses while the exact daemon PID remains running', linux, async t => {
  const f = await installedV9(t);
  const { command: node, args: [entry, ...args] } = claude(f);
  const response = launch(f, entry, args, { node, input: tool('find_memory_candidates', query) });
  assert.equal(response.status, 0, response.stderr);
  assert.equal(JSON.parse(JSON.parse(response.stdout).result.content[0].text).ok, true);
  const identity = statSync(f.target, { bigint: true });
  const runtime = await runtimeDirectory();
  const matching = readdirSync(runtime.path).filter(name => /^d-[a-f0-9]{32}\.json$/u.test(name))
    .map(name => readJSON(join(runtime.path, name)))
    .filter(row => row.identity.store.dev === String(identity.dev) && row.identity.store.ino === String(identity.ino));
  assert.equal(matching.length, 1);
  const { owner } = matching[0];
  assert.equal(verifiedOwner(owner), true);
  process.kill(owner.pid, 'SIGSTOP');
  try {
    assert.equal(assertRefusal(f, 'busy', 'busy').reason, 'cutover_daemon_busy');
    assert.equal(existsSync(f.journal), false);
  } finally {
    if (verifiedOwner(owner)) process.kill(owner.pid, 'SIGCONT');
  }
});

test('either client capture setup lock blocks upgrading without leaving a new fence', supported, async t => {
  const f = await installedV9(t, { capture: true });
  for (const client of ['claude', 'codex']) {
    const lock = join(f.root, 'capture', client, '.setup.lock');
    await stateLock(lock, async () => {
      assert.equal(assertRefusal(f, 'busy', 'busy').reason, 'state_busy');
      assert.equal(existsSync(f.journal), false);
      assert.equal(existsSync(f.fence), false);
    });
  }
  assert.equal(version(f.target), 9);
});

test('hard links and a symbolic alias at the activated pathname refuse as unsafe', supported, async t => {
  const f = await installedV9(t);
  const alias = join(f.parent, 'other.sqlite');
  const before = readFileSync(f.target);
  linkSync(f.target, alias);
  try { assertRefusal(f, 'unsafe_path', 'unsafe_path'); }
  finally { unlinkSync(alias); }
  renameSync(f.target, alias);
  symlinkSync(alias, f.target);
  try { assertRefusal(f, 'unsafe_path', 'unsafe_path'); }
  finally {
    unlinkSync(f.target);
    renameSync(alias, f.target);
  }
  assert.deepEqual(readFileSync(f.target), before);
  assert.equal(existsSync(f.journal), false);
});

test('physical identity, SQLite store ID and unknown schema version each refuse', supported, async t => {
  const f = await installedV9(t);
  const activation = join(f.maintenance, 'activation.json');
  const receipt = readFileSync(activation);
  const wrong = { ...JSON.parse(receipt), target: '0:0' };
  writeFileSync(activation, JSON.stringify(wrong));
  try { assertRefusal(f, 'store_refused', 'foreign_store'); }
  finally { writeFileSync(activation, receipt); }
  sqlite(f.target, db => db.exec("UPDATE cairn_store SET store_id = 'synthetic-foreign-store'"));
  assertRefusal(f, 'store_refused', 'foreign_store');
  sqlite(f.target, db => {
    db.prepare('UPDATE cairn_store SET store_id = ?').run(f.expectedStoreId);
    db.exec('PRAGMA user_version = 99');
  });
  assertRefusal(f, 'store_refused', 'unknown_version');
  assert.equal(existsSync(f.journal), false);
});

test('I/O, incomplete backups and failed verification refuse with exit 2 and no backup announcement', supported, async t => {
  const f = await installedV9(t);
  assertRefusal(f, 'io', 'io', 'commit');
  const { backupDirectory } = readJSON(f.journal);
  const proofPath = join(backupDirectory, 'proof.json');
  const proof = readFileSync(proofPath);
  unlinkSync(proofPath);
  assert.equal(assertRefusal(f, 'backup_refused', 'backup_partial').path, backupDirectory);
  writeFileSync(proofPath, proof, { mode: 0o600 });
  const upgraded = await directUpgrade(f);
  const newProof = join(upgraded.backupDirectory, 'proof.json');
  const saved = readFileSync(newProof);
  writeFileSync(newProof, JSON.stringify({ ...JSON.parse(saved), byteDigest: '0'.repeat(64) }));
  const answer = assertRefusal(f, 'backup_refused', 'backup_mismatch');
  assert.equal(answer.path, upgraded.backupDirectory);
  assert.ok(existsSync(f.fence));
  assert.equal(version(f.target), 10);
});
