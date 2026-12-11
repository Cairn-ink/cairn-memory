import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { verifiedOwner } from '../../../adapters/mcp/local-daemon-liveness.mjs';
import { runtimeDirectory } from '../../../adapters/mcp/local-daemon-state.mjs';
import { withWriteObserver } from '../../../integrations/client/private-state.mjs';
import { stateLock } from '../../../integrations/client/state-lock.mjs';
import { withStdio } from '../../../packaging/test/fixtures/local-host-wire-replay.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { verifySqliteUpgradeBackup } from '../../adapter-sqlite/src/schema/upgrade.mjs';
import { upgradeLocalCardVectors } from '../lib/local-card-vector-upgrade.mjs';
import { reclaimMaintenance } from '../lib/local-cutover-reclaim.mjs';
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
const toV9 = path => sqlite(path, db => db.exec('DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance; DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9'));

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
  assert.equal(version(f.target), 11);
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
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readDescriptor, withLocalLock } from ${JSON.stringify(descriptorURL)};
import { upgradeLocalCardVectors } from ${JSON.stringify(upgradeURL)};
import { translator } from ${JSON.stringify(messagesURL)};
const [root, fault] = process.argv.slice(1);
if (fault === 'unlink-fence') {
  const unlink = fs.unlink;
  fs.unlink = path => basename(path) === 'repair.json'
    ? Promise.reject(Object.assign(new Error('synthetic unlink fault'), { code: 'EACCES' }))
    : unlink(path);
  syncBuiltinESMExports();
} else if (fault === 'probe') {
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql === 'PRAGMA user_version') throw new Error('synthetic read I/O fault');
    return prepare.call(this, sql);
  };
} else if (fault === 'commit') {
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
  assert.equal(row.key, 'local_sqlite_upgrade_' + key);
  assert.equal(row.code, 'sqlite_upgrade_' + code);
  return row;
}

function assertVerified(f, directory) {
  assert.equal(verifySqliteUpgradeBackup({ backupDirectory: directory, expectedStoreId: f.expectedStoreId }).from, 9);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(directory).sort(), ['proof.json', 'store.sqlite']);
  assert.equal(version(join(directory, 'store.sqlite')), 9);
  assert.equal(version(f.target), 11);
  assert.equal(existsSync(f.fence), false);
  assert.equal(readJSON(f.journal).phase, 'complete');
}

function assertInstalledServing(f) {
  const { args: [entry, ...args] } = claude(f);
  const mcp = launch(f, entry, args);
  const raw = launch(f, entry, ['raw', 'list', ...args]);
  assert.equal(mcp.status, 0, mcp.stdout + mcp.stderr);
  assert.equal(raw.status, 0, raw.stdout + raw.stderr);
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
  // The qualification module creates its scratch under tmpdir() when first imported. On macOS that is a
  // symlinked /var path, which the fixture-client guard refuses, so import it under a real-path workspace.
  const workspace = createTestWorkspace(t);
  const originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = workspace.path;
  let withUpgradeInstallers;
  try {
    ({ withUpgradeInstallers } = await import('../../../tools/testing/local-cutover-upgrade.qualification.mjs'));
  } finally {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
  }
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
    assert.deepEqual(await upgrade(), { version: 11 });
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
    assert.equal(result.version, 11);
    const nextReceipt = readJSON(join(f.maintenance, 'sqlite-v10-to-v11.json'));
    assert.deepEqual(lines, [result.backupDirectory, nextReceipt.backupDirectory].map(path => 'Verified SQLite v9 backup: ' + path));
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
  const next = readJSON(join(f.maintenance, 'sqlite-v10-to-v11.json')).backupDirectory;
  assert.deepEqual(output, [first.backupDirectory, next].map(path => '已驗證的 SQLite v9 備份：' + path));
  assert.deepEqual(readFileSync(f.target), bytes);
  assert.deepEqual(readFileSync(f.journal), receipt);
  assert.deepEqual(readdirSync(dirname(first.backupDirectory)).sort(),
    [first.backupDirectory, next].map(path => path.split('/').at(-1)).sort());
});

test('a completed receipt is reused while a capture setup lock is held', supported, async t => {
  const f = await installedV9(t, { capture: true });
  const first = await directUpgrade(f);
  assertInstalledServing(f);
  const lock = join(f.root, 'capture', 'claude', '.setup.lock');
  const rerun = await stateLock(lock, () => directUpgrade(f).catch(error => error));
  assertInstalledServing(f);
  assert.deepEqual(rerun, first);
  assert.equal(existsSync(f.fence), false);
});

test('a completed receipt is reused while an installed MCP session has the store open', supported, async t => {
  const f = await installedV9(t);
  const first = await directUpgrade(f);
  assertInstalledServing(f);
  const rerun = await withInstalledMcp(f, async (_request, call) => {
    await call('find_memory_candidates', query);
    const result = await directUpgrade(f).catch(error => error);
    await call('find_memory_candidates', query);
    return result;
  });
  assertInstalledServing(f);
  assert.deepEqual(rerun, first);
  assert.equal(existsSync(f.fence), false);
});

test('a completed receipt is reused silently with a partial or deleted backup', supported, async t => {
  const f = await installedV9(t);
  const first = await directUpgrade(f);
  const receipt = readFileSync(f.journal);
  unlinkSync(join(first.backupDirectory, 'proof.json'));
  const en = [], zh = [];
  const observesNoFence = ({ path }) => assert.notEqual(path, f.fence, 'a completed rerun published a fence');
  const partial = await withWriteObserver(observesNoFence, () => directUpgrade(f, en)).catch(error => error);
  assertInstalledServing(f);
  rmSync(first.backupDirectory, { recursive: true });
  const deleted = await directUpgrade(f, zh).catch(error => error);
  assertInstalledServing(f);
  assert.deepEqual(partial, first);
  assert.deepEqual(deleted, first);
  assert.deepEqual([en, zh], [[], []]);
  assert.deepEqual(readFileSync(f.journal), receipt);
  assert.equal(existsSync(first.backupDirectory), false);
  assert.equal(existsSync(f.fence), false);
});

test('a completed receipt is reused without stopping the running shared daemon', linux, async t => {
  const f = await installedV9(t);
  const first = await directUpgrade(f);
  const { command: node, args: [entry, ...args] } = claude(f);
  const reply = launch(f, entry, args, { node, input: tool('find_memory_candidates', query) });
  assert.equal(reply.status, 0, reply.stderr);
  assert.equal(JSON.parse(JSON.parse(reply.stdout).result.content[0].text).ok, true);
  const { dev, ino } = statSync(f.target, { bigint: true });
  const { path: runtime } = await runtimeDirectory();
  const matching = readdirSync(runtime).filter(name => /^d-[a-f0-9]{32}\.json$/u.test(name))
    .map(name => readJSON(join(runtime, name)))
    .filter(row => row.identity.store.dev === String(dev) && row.identity.store.ino === String(ino));
  assert.equal(matching.length, 1);
  const { owner } = matching[0];
  assert.equal(verifiedOwner(owner), true);
  assert.deepEqual(await directUpgrade(f), first);
  assert.equal(verifiedOwner(owner), true);
});

test('refusals after completion preserve both an absent fence and an existing fence', supported, async t => {
  const f = await installedV9(t);
  await directUpgrade(f);
  const receipt = readFileSync(f.journal);
  const { version, activation, storeId, target } = JSON.parse(receipt);
  const fence = JSON.stringify({ version, activation, storeId, target, operation: 'sqlite-v9-to-v10' }) + '\n';
  for (const prior of [undefined, fence]) {
    if (prior) writeFileSync(f.fence, prior, { mode: 0o600 });
    const checkFence = () => assert.equal(existsSync(f.fence) ? readFileSync(f.fence, 'utf8') : undefined, prior);
    assertRefusal(f, 'io', 'io', 'probe');
    checkFence();

    const alias = join(f.parent, 'other.sqlite');
    linkSync(f.target, alias);
    try { assertRefusal(f, 'unsafe_path', 'unsafe_path'); }
    finally { unlinkSync(alias); }
    checkFence();

    sqlite(f.target, db => db.exec("UPDATE cairn_store SET store_id = 'synthetic-foreign-store'"));
    try { assertRefusal(f, 'store_refused', 'foreign_store'); }
    finally { sqlite(f.target, db => db.prepare('UPDATE cairn_store SET store_id = ?').run(f.expectedStoreId)); }
    checkFence();

    writeFileSync(f.journal, JSON.stringify({ ...JSON.parse(receipt), backupDirectory: alias }) + '\n');
    try { assertRefusal(f, 'backup_refused', 'backup_mismatch'); }
    finally { writeFileSync(f.journal, receipt); }
    checkFence();
    if (prior) await directUpgrade(f); // Recover an interruption after receipt publication.
    assert.equal(existsSync(f.fence), false);
    assertInstalledServing(f);
  }
});

test('keyless setup resumes the journaled upgrade, keeps consent and refuses a foreign fence', supported, async t => {
  const f = await installedV9(t);
  const consent = join(f.maintenance, 'provider-consent.json');
  const v1 = JSON.stringify({ version: 1, owner: f.descriptor.ownerId, project: f.descriptor.projectId,
    profile: 'openai-baseline-v1' }) + '\n';
  writeFileSync(consent, v1, { mode: 0o600 });
  await assert.rejects(withWriteObserver(({ path }) => {
    if (path === f.journal) throw new Error('synthetic interruption after intent');
  }, () => directUpgrade(f)), { key: 'local_sqlite_upgrade_io', code: 2 });
  const fence = readFileSync(f.fence);
  assert.equal(readJSON(f.journal).phase, 'intent');
  assert.equal(version(f.target), 9);

  const output = operator(f, setup);
  assert.doesNotMatch(output, /Detach and purge|memories are still on this computer/u);
  assert.equal(readJSON(f.journal).phase, 'complete');
  assert.equal(existsSync(f.fence), false);
  assert.equal(version(f.target), 11);
  assert.equal(readFileSync(consent, 'utf8'), v1);

  const foreign = JSON.stringify({ ...JSON.parse(fence), target: '0:0' }) + '\n';
  writeFileSync(f.fence, foreign, { mode: 0o600 });
  const refusal = operator(f, setup, { code: 2 });
  assert.ok(refusal.includes(
    'This SQLite upgrade is blocked by an unrecognized repair file. ' +
    'It is safe to remove this file only when no Cairn MCP server is running. Then rerun setup --local.\n' +
    f.fence + '\n'), refusal);
  assert.equal(readFileSync(f.fence, 'utf8'), foreign);
  assert.equal(readJSON(f.journal).phase, 'complete');
  assert.equal(version(f.target), 11);
  assert.equal(readFileSync(consent, 'utf8'), v1);
});

test('an unlink failure during cleanup preserves the original busy refusal', supported, async t => {
  const f = await installedV9(t, { capture: true });
  const lock = join(f.root, 'capture', 'claude', '.setup.lock');
  await stateLock(lock, async () => {
    assert.equal(assertRefusal(f, 'busy', 'busy', 'unlink-fence').reason, 'state_busy');
    assert.equal(existsSync(f.journal), false);
    assert.equal(existsSync(f.fence), true);
  });
  await directUpgrade(f);
  assertInstalledServing(f);
});

test('reclaim accepts a completed upgrade journal and its private temporary file', supported, async t => {
  const f = await installedV9(t);
  const { backupDirectory } = await directUpgrade(f);
  const temporary = f.journal + '.tmp-123-00000000-0000-0000-0000-000000000000';
  writeFileSync(temporary, readFileSync(f.journal), { mode: 0o600 });
  await reclaimMaintenance(f.root, f.maintenance);
  assert.equal(existsSync(f.maintenance), false);
  assert.equal(existsSync(backupDirectory), true);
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
  }, () => directUpgrade(f)), { key: 'local_sqlite_upgrade_io', code: 2 });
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
    try { await assert.rejects(directUpgrade(f), { key: 'local_sqlite_upgrade_io', code: 2 }); }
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
    const next = readJSON(join(f.maintenance, 'sqlite-v10-to-v11.json')).backupDirectory;
    assert.deepEqual(output, [backupDirectory, next].map(path => 'Verified SQLite v9 backup: ' + path));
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
  assertRefusal(f, 'store_newer', 'store_newer');
  assert.equal(existsSync(f.journal), false);
});

test('I/O, incomplete backups and failed verification of an unfinished upgrade refuse with exit 2', supported, async t => {
  const f = await installedV9(t);
  assertRefusal(f, 'io', 'io', 'commit');
  const { backupDirectory } = readJSON(f.journal);
  const proofPath = join(backupDirectory, 'proof.json');
  const proof = readFileSync(proofPath);
  unlinkSync(proofPath);
  assert.equal(assertRefusal(f, 'backup_refused', 'backup_partial').path, backupDirectory);
  writeFileSync(proofPath, proof, { mode: 0o600 });
  writeFileSync(proofPath, JSON.stringify({ ...JSON.parse(proof), byteDigest: '0'.repeat(64) }));
  assert.equal(assertRefusal(f, 'backup_refused', 'backup_mismatch').path, backupDirectory);
  assert.equal(existsSync(f.fence), true);
  writeFileSync(proofPath, proof);
  const upgraded = await directUpgrade(f);
  assertVerified(f, upgraded.backupDirectory);
});
