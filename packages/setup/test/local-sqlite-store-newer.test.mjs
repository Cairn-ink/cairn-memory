import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SQLITE_APPLICATION_ID, SQLITE_PHYSICAL_VERSION } from '../../adapter-sqlite/src/schema/layout.mjs';
import { inspectSqliteUpgradeStore } from '../../adapter-sqlite/src/schema/upgrade.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { translator } from '../lib/messages.mjs';
import { columns } from '../lib/output.mjs';
import { claude, confirm, legacyFixture, operator, prepare, setup } from './local-cutover-fix-support.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const latest = 'npx @cairn-ink/memory@latest setup --local';

/** Move an installed store one layout past this runtime, as a newer Cairn would. */
function makeNewer(target) {
  const db = new DatabaseSync(target);
  try { db.exec(`PRAGMA user_version = ${SQLITE_PHYSICAL_VERSION + 1}`); }
  finally { db.close(); }
  return readFileSync(target);
}

/** The message comes first, then the command on its own line, with no generic text or resume line. */
function assertLatestSetup(output) {
  const lines = output.split('\n');
  const message = lines.indexOf(translator('en')('local_sqlite_upgrade_store_newer'));
  assert.notEqual(message, -1, output);
  // The command gets a line of its own, so it is never wrapped and can be copied as is.
  assert.equal(lines[message + 1], latest, output);
  assert.doesNotMatch(output, /identity or schema does not match|Setup is incomplete/u);
}

// An older setup (for example one npx kept in its cache) can meet a store that a newer Cairn already upgraded.
// It must say that and name the latest setup, not report a store that does not match.
test('setup on a store a newer Cairn upgraded asks for the latest setup and leaves the store alone', supported, async t => {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const target = claude(f).args[2];
  const before = makeNewer(target);

  assertLatestSetup(operator(f, setup, { code: 2 }));
  assert.deepEqual(readFileSync(target), before);
});

test('reattaching a detached store a newer Cairn upgraded prints the command right after the message', supported, async t => {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const target = claude(f).args[2];
  operator(f, ['uninstall', '--local', '--yes']);
  const before = makeNewer(target);

  // Reattach installs the engine before it reads the store, so a progress line follows the command.
  assertLatestSetup(operator(f, setup, { code: 2 }));
  assert.deepEqual(readFileSync(target), before);
});

const hashKey = 'a'.repeat(64);
const mine = 'synthetic-store-mine';

/** A store one layout past this runtime, holding the given identity rows. */
function futureStore(t, rows, { table = 'singleton INTEGER, store_id TEXT, session_hash_key TEXT', app = SQLITE_APPLICATION_ID,
  encoding = 'UTF-8' } = {}) {
  const path = join(createTestWorkspace(t).path, 'store.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA encoding = '${encoding}'; PRAGMA application_id = ${app}; PRAGMA user_version = ${SQLITE_PHYSICAL_VERSION + 1}`);
    if (table) {
      db.exec(`CREATE TABLE cairn_store (${table})`);
      for (const row of rows) db.prepare(`INSERT INTO cairn_store VALUES (${row.map(() => '?').join(', ')})`).run(...row);
    }
  } finally { db.close(); }
  return path;
}

function inspect(path) {
  try { inspectSqliteUpgradeStore({ path, expectedStoreId: mine }); }
  catch (error) { return error.code; }
  return 'accepted';
}

test('only this installation\'s single valid identity row reads as a newer store', t => {
  const cases = [
    ['this installation', [[1, mine, hashKey]], {}, 'sqlite_upgrade_store_newer'],
    ['another installation', [[1, 'synthetic-store-other', hashKey]], {}, 'sqlite_upgrade_foreign_store'],
    ['an extra row ahead of a foreign singleton', [[0, mine, hashKey], [1, 'synthetic-store-other', hashKey]], {},
      'sqlite_upgrade_unknown_version'],
    ['a non-singleton row', [[0, mine, hashKey]], {}, 'sqlite_upgrade_unknown_version'],
    ['a malformed session key', [[1, mine, 'not-a-key']], {}, 'sqlite_upgrade_unknown_version'],
    ['no identity row', [], {}, 'sqlite_upgrade_unknown_version'],
    ['no identity table', [], { table: '' }, 'sqlite_upgrade_unknown_version'],
    ['no store ID column', [[1, hashKey]], { table: 'singleton INTEGER, session_hash_key TEXT' }, 'sqlite_upgrade_unknown_version'],
    ['another application', [[1, mine, hashKey]], { app: 1 }, 'sqlite_upgrade_unknown_version'],
    ['a UTF-16 store', [[1, mine, hashKey]], { encoding: 'UTF-16le' }, 'sqlite_upgrade_unknown_version'],
  ];
  for (const [name, rows, options, code] of cases) assert.equal(inspect(futureStore(t, rows, options)), code, name);
});

test('SQLite faults while reading a newer store\'s identity keep their own refusal', t => {
  const path = futureStore(t, [[1, mine, hashKey]]);
  const prepareSql = DatabaseSync.prototype.prepare;
  const cases = [[10, 'sqlite_upgrade_io'], [266, 'sqlite_upgrade_io'], [5, 'sqlite_upgrade_busy'],
    [776, 'sqlite_upgrade_hot_journal'], [1, 'sqlite_upgrade_unknown_version']];
  for (const [errcode, code] of cases) {
    DatabaseSync.prototype.prepare = function (sql) {
      if (/\bFROM cairn_store\b/u.test(sql)) {
        throw Object.assign(new Error('synthetic identity read fault'), { code: 'ERR_SQLITE_ERROR', errcode });
      }
      return prepareSql.call(this, sql);
    };
    try { assert.equal(inspect(path), code, String(errcode)); }
    finally { DatabaseSync.prototype.prepare = prepareSql; }
  }
  assert.equal(inspect(path), 'sqlite_upgrade_store_newer');
});

test('the newer-store message asks for the latest setup in both languages and fits one line', () => {
  for (const lang of ['en', 'zh']) {
    const text = translator(lang)('local_sqlite_upgrade_store_newer');
    assert.match(text, /latest setup:$|最新版的 setup：$/u);
    assert.doesNotMatch(text, /[{}\n]/u);
    assert.ok(columns(text) <= 80, text);
  }
});

test('the installed engine names the latest setup when its store is newer', () => {
  for (const file of ['host.mjs', 'capture-cli.mjs']) {
    const source = readFileSync(new URL(`../../../packaging/core-local/${file}`, import.meta.url), 'utf8');
    assert.ok(source.includes(`Run ${latest} to update.`), file);
    assert.ok(!source.includes('Run setup --local to update.'), file);
  }
});
