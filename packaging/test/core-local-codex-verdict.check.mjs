import assert from 'node:assert/strict';
import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { KNOWN_FORMATS, savingVerdict } from '../core-local/capture-codex-qualification.mjs';
import { codexDiagnostics, keyed, markClearOnceBlock, noteBlockCause, noteFormat } from '../core-local/capture-state.mjs';
import { showCapture } from '../../packages/setup/lib/local-capture.mjs';
import { translator } from '../../packages/setup/lib/messages.mjs';

test('an unchecked host inherits a changed verdict until qualified', async t => {
  const { path } = createTestWorkspace(t);
  const support = join(path, 'support'), cache = join(support, 'qualification'), config = join(support, 'installation.json');
  const host = { identity: 'a'.repeat(64), kind: 'cli', binaryPath: join(path, 'program') };
  const status = async () => (await savingVerdict(config, host)).status;
  await mkdir(support, { mode: 0o700 });
  assert.equal(await status(), 'unchecked');
  await mkdir(cache, { mode: 0o700 });
  const policy = createHash('sha256').update(JSON.stringify(KNOWN_FORMATS)).digest('hex');
  const other = { policy, status: 'changed', identity: 'b'.repeat(64), version: '1.0.0' };
  const file = join(cache, other.identity + '.json');
  await writeFile(file, JSON.stringify(other), { mode: 0o600 });
  assert.equal(await status(), 'changed');
  await writeFile(file, JSON.stringify({ ...other, policy: '0'.repeat(64) }));
  assert.equal(await status(), 'unchecked');
  await writeFile(file, JSON.stringify({ ...other, policy: '' }));
  assert.equal(await status(), 'changed', 'not the mark of any version');
  await writeFile(file, JSON.stringify({ ...other, policy: '0'.repeat(64) }));
  await chmod(file, 0o644);
  assert.equal(await status(), 'changed');
  await writeFile(join(cache, host.identity + '.json'), JSON.stringify({ ...other, identity: host.identity,
    status: 'qualified', readable: true }), { mode: 0o600 });
  assert.equal(await status(), 'qualified');
});

test('recent unknown records count once per event and clear on a clean save', async t => {
  const { path } = createTestWorkspace(t);
  const directory = join(path, 'engine');
  await mkdir(directory, { mode: 0o700 });
  for (const count of [1, 2, 3]) {
    await noteFormat(directory, true);
    assert.equal((await codexDiagnostics(directory)).skips, count);
  }
  assert.equal((await stat(join(directory, 'format-skips.json'))).mode & 0o777, 0o600);
  await noteFormat(directory, false);
  assert.equal((await codexDiagnostics(directory)).skips, 0);
});

test('a block for another reason is not counted as a format that an earlier version could not read', async t => {
  const { path } = createTestWorkspace(t);
  const directory = join(path, 'engine'), sessions = join(path, 'state', 'sessions'), key = Buffer.alloc(32, 1);
  for (const folder of [directory, join(path, 'state'), sessions]) await mkdir(folder, { mode: 0o700 });
  await writeFile(join(path, 'identity.key'), key.toString('hex'), { mode: 0o600 });
  const sessionKey = 'c'.repeat(64), identity = { sessionKey, directory: sessions, client: 'codex', key };
  const cursor = { sessionKey, blockedReason: 'source_unavailable', offset: 42, source: { identity: sessionKey, anchor: { commitment: sessionKey } } };
  await writeFile(join(sessions, sessionKey + '.json'), JSON.stringify(cursor), { mode: 0o600 });
  await markClearOnceBlock(identity, cursor, 'source_unavailable');
  await noteBlockCause(identity, cursor, 'source_unavailable');
  const { format, stopped } = await codexDiagnostics(directory);
  assert.deepEqual([format, stopped], [1, 0]);
  // An earlier version found it. The block of this version came from a failed read at the same place.
  await writeFile(join(sessions, sessionKey + '.block-cause'), keyed(key, 'block-cause',
    ['source_unavailable', sessionKey, 42, 0, 'an earlier version']).digest('hex'), { mode: 0o600 });
  const later = await codexDiagnostics(directory);
  assert.deepEqual([later.format, later.stopped], [0, 1]);
  // The next hook tries it again when this version has not looked at the place yet.
  await rm(join(sessions, sessionKey + '.source-unavailable-block'));
  const next = await codexDiagnostics(directory);
  assert.deepEqual([next.format, next.refused, next.stopped], [0, 0, 0]);
});

for (const lang of ['zh', 'en']) test('unchecked saving is on in ' + lang, () => {
  const t = translator(lang);
  for (const status of ['unchecked', 'changed']) {
    const lines = [];
    const outcome = showCapture('codex', { status: 'active', qualification: { status } },
      { t, write: line => lines.push(line), platform: 'linux' });
    assert.equal(outcome.state, status === 'unchecked' ? 'on' : 'blocked');
    assert.ok(lines.includes(t('local_capture_codex_' + status)));
  }
});
