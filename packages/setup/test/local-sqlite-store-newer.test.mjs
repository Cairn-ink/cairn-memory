import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SQLITE_PHYSICAL_VERSION } from '../../adapter-sqlite/src/schema/layout.mjs';
import { translator } from '../lib/messages.mjs';
import { columns } from '../lib/output.mjs';
import { claude, confirm, legacyFixture, operator, prepare, setup } from './local-cutover-fix-support.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const latest = 'npx @cairn-ink/memory@latest setup --local';

// An older setup (for example one npx kept in its cache) can meet a store that a newer Cairn already upgraded.
// It must say that and name the latest setup, not report a store that does not match.
test('setup on a store a newer Cairn upgraded asks for the latest setup and leaves the store alone', supported, async t => {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const target = claude(f).args[2];
  const db = new DatabaseSync(target);
  try { db.exec(`PRAGMA user_version = ${SQLITE_PHYSICAL_VERSION + 1}`); }
  finally { db.close(); }
  const before = readFileSync(target);

  const output = operator(f, setup, { code: 2 });
  const lines = output.split('\n');
  const message = lines.indexOf(translator('en')('local_sqlite_upgrade_store_newer'));
  assert.notEqual(message, -1, output);
  // The command gets a line of its own, so it is never wrapped and can be copied as is.
  assert.equal(lines[message + 1], latest, output);
  assert.doesNotMatch(output, /identity or schema does not match|Setup is incomplete/u);
  assert.deepEqual(readFileSync(target), before);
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
