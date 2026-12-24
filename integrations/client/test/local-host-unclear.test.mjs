import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { hostFixture } from './fixtures/local-host-workspace.mjs';
import { codex } from './fixtures/raw-fixtures.mjs';
import { countUnclearRuns } from '../../codex/unclear-runs.mjs';

test('the former local engine saves nothing from a Codex that a person or a program could have started, and counts the conversation once', async t => {
  const f = await hostFixture(t, { client: 'codex' }), host = { binaryPath: f.binary, identity: f.verdict.identity, kind: 'cli' };
  const call = (action, more = {}) => f.call(action, undefined, { detectHost: async () => ({ ...host, ...more }) });
  const count = () => countUnclearRuns(f.workspace.path), unclear = { execSession: true, unclear: true };
  const saved = () => {
    const db = new DatabaseSync(f.databasePath, { readOnly: true });
    try { return db.prepare('SELECT count(*) n FROM raw_parts WHERE saved=1').get().n; } finally { db.close(); }
  };
  f.config.interpretation = 'raw-only'; f.save();
  f.profile.configDigest = createHash('sha256').update(readFileSync(f.configPath)).digest('hex'); f.saveProfile();
  await f.call('prepare');
  assert.equal((await call('initialize', unclear)).reason, 'host_unqualified');
  assert.equal(await count(), undefined, 'only the end of a turn counts');
  assert.equal((await call('initialize')).status, 'ready');
  const row = codex('copper later turn');
  row.timestamp = new Date().toISOString(); row.payload.item.id = 'later-native-id';
  appendFileSync(f.sourcePath, JSON.stringify(row) + '\n');
  const text = readFileSync(f.sourcePath, 'utf8');
  writeFileSync(f.sourcePath, text.replace('"source":"cli"', '"source":"exec"'));
  assert.equal((await call('run', unclear)).reason, 'source_unqualified');
  writeFileSync(f.sourcePath, text);
  assert.equal((await call('run', { execSession: true })).reason, 'host_unqualified');
  assert.equal(await count(), undefined, 'a run that is known to be a program is no unclear one');
  for (let i = 0; i < 2; i++) assert.equal((await call('run', unclear)).reason, 'host_unqualified');
  assert.equal(await count(), '1');
  assert.equal(saved(), 0);
  assert.equal((await call('run')).status, 'progress');
  assert.equal(saved(), 1);
  assert.equal(await count(), '1');
});
