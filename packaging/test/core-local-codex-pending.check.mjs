import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { sessionSourceMetadata } from '../../integrations/codex/session-source.mjs';
import { advanceCapture } from '../core-local/capture-progress.mjs';
import { cursorSource, openWorkerSource, sourceBudget } from '../core-local/capture-source.mjs';

const fixture = name => new URL('./fixtures/codex-pending/' + name, import.meta.url);
// The released engine wrote these files. The second one is a reply whose delivery this version does not know.
for (const [name, content, evidence, sample = 'pending'] of [
  ['released pending keeps its original event', 'Synthetic opening.', true],
  ['a result that cannot be read keeps the message waiting', 'Synthetic opening.', 'later'],
  ['no matching version stops recovery', 'Synthetic opening.', false],
  ['released pending is finished although this version would leave it out', 'Synthetic answer.', true, 'pending-delivery'],
]) test(name, async t => {
  // The folder above the settings may be open to nobody else.
  const path = join(createTestWorkspace(t).path, 'codex');
  await mkdir(path, { mode: 0o700 });
  const { sessionId, messageId, occurredAt, projectId, ...projection } = JSON.parse(await readFile(fixture(sample + '.json')));
  const sourcePath = join(path, 'session.jsonl'), config = join(path, 'installation.json');
  await copyFile(fixture(sample + '.jsonl'), sourcePath);
  const cache = join(path, 'qualification');
  await mkdir(cache, { mode: 0o700 });
  for (const [index, version] of ['0.178.0', ...(evidence ? ['0.179.0'] : [])].entries()) {
    const identity = String(index).repeat(64);
    await writeFile(join(cache, identity + '.json'), JSON.stringify({ identity, version, policy: 'old', status: 'changed' }), { mode: 0o600 });
  }
  const right = join(cache, '1'.repeat(64) + '.json');
  if (evidence === 'later') await chmod(right, 0o644);
  const operation = { check() {}, remaining: () => 60000, signal: new AbortController().signal };
  const identity = { key: Buffer.alloc(32, 1), sessionKey: 'b'.repeat(64), wireSessionId: projection.wireSessionId,
    cursorPath: join(path, 'cursor.json'), authorityCommitment: 'c'.repeat(64) };
  const options = { config, directory: path, authority: { client: 'codex', namespace: { projectId }, expectedNamespaceGeneration: projection.generation } };
  const { formatAuthority } = await sessionSourceMetadata(sourcePath, sessionId);
  const context = { sessionId, sourcePath, formatAuthority };
  const bytes = sourceBudget(operation), opened = await openWorkerSource(context, operation, bytes);
  t.after(() => opened.close());
  const offset = projection.range.start;
  const cursor = { version: 'local-raw-cursor-v1', sessionKey: identity.sessionKey, wireSessionId: projection.wireSessionId,
    authorityCommitment: identity.authorityCommitment, epoch: 0, offset, issuedOrdinal: 1,
    source: await cursorSource(identity, opened, offset), selection: {}, blockedReason: null,
    pending: { projection, attempts: 1, state: 'dispatched', lastAttemptAt: 1, nextEligibleAt: 280001 } };
  // Simulate a lost acknowledgement after the original admission.
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE saved (event TEXT PRIMARY KEY, content TEXT)');
  const insert = db.prepare('INSERT OR IGNORE INTO saved VALUES (?, ?)');
  insert.run(projection.eventId, content);
  const calls = [];
  const run = () => advanceCapture({ options, identity, context, opened, cursor, operation, bytes,
    dispatch(selection, input, recovering) {
      insert.run(selection.eventId, input.content);
      calls.push([selection.eventId, input.id, input.content, recovering]);
      return { status: 'done' };
    } });
  if (evidence === 'later') {
    assert.deepEqual(await run(), { status: 'waiting', reason: 'work_limit' });
    assert.deepEqual([calls, cursor.blockedReason, cursor.pending.projection], [[], null, projection]);
    await chmod(right, 0o600);
    cursor.pending = { projection, attempts: 1, state: 'dispatched', lastAttemptAt: 1, nextEligibleAt: 280001 };
  }
  const outcome = await run();
  if (!evidence) {
    assert.equal(outcome.reason, 'source_changed');
    assert.deepEqual(calls, []);
    return;
  }
  assert.equal(outcome.status, 'progress', JSON.stringify(outcome));
  assert.equal(cursor.pending, null);
  assert.equal((await run()).status, 'ready');
  assert.equal(db.prepare('SELECT count(*) AS n FROM saved').get().n, 1);
  assert.deepEqual(calls, [[projection.eventId, messageId, content, true]]);
});
