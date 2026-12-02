import assert from 'node:assert/strict';
import { appendFile, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { dispatchCapture } from '../core-local/capture-dispatch.mjs';
import { advanceCapture } from '../core-local/capture-progress.mjs';
import { RECORD_LIMIT, cursorSource, openWorkerSource, sourceBudget, verifyCursorSource } from '../core-local/capture-source.mjs';
import { bindRoot, initializeSession, loadIdentity, readSession } from '../core-local/capture-state.mjs';
import { privateDirectory } from '../../integrations/client/private-state.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const long = '鮭麺閃'.repeat(6_667);
const record = (id, content, role = 'user', padding = '') =>
  JSON.stringify({ type: role, uuid: id, message: { content } }) + padding + '\n';
const a = record('a', 'Message A');
const overLimit = record('long', long);
const b = record('b', 'Message B', 'assistant');
const c = record('c', 'Message C');
const scope = { owner: 'synthetic-owner', namespace: 'project\0synthetic-project' };

async function fixture(t, transcript, { at = 0, blockedReason = null, attempted = false, ownSkillTurn = false } = {}) {
  const { path } = createTestWorkspace(t, { prefix: 'core-local-capture-limit-' });
  const options = { stateRoot: join(path, 'state'), identityKeyPath: join(path, 'identity.key'), authority: {
    client: 'claude-code', namespace: { projectId: 'synthetic-project' }, storeId: 'synthetic-store',
    targetId: 'synthetic-target', expectedNamespaceGeneration: 'initial',
  } };
  const context = { sessionId: 'synthetic-session', sourcePath: join(path, 'transcript.jsonl'), pluginRoot: path, formatAuthority: null };
  const operation = { signal: new AbortController().signal, check() {}, remaining: () => 110_000 };
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE captured (event_id TEXT PRIMARY KEY, message TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO captured VALUES (?, ?)');
  const calls = [];
  const service = {
    enqueueCapture(_scope, input) {
      calls.push(input);
      insert.run(input.eventId, JSON.stringify(input.messages[0]));
      return { status: 'accepted' };
    },
    runCapture() { return { status: 'done', result: {} }; },
  };
  await privateDirectory(options.stateRoot);
  await writeFile(options.identityKeyPath, '1'.repeat(64), { mode: 0o600 });
  await writeFile(context.sourcePath, transcript, { mode: 0o600 });
  const identity = await loadIdentity(options, context, operation);
  await bindRoot(options, identity, true, operation);
  const opened = await openWorkerSource(context, operation, sourceBudget(operation));
  try {
    const pending = attempted ? { state: 'blocked', attempts: 1, lastAttemptAt: 1, nextEligibleAt: 125_001,
      projection: { version: 1, profile: 'raw-producer-v1', client: 'claude-code', wireSessionId: identity.wireSessionId,
        generation: 'initial', epoch: 0, range: { start: at, end: at + Buffer.byteLength(overLimit) }, messageOrdinal: 1,
        role: 'user', sourceIdentity: 'a'.repeat(64), contentIdentity: 'b'.repeat(64), totalUnits: long.length,
        totalBytes: Buffer.byteLength(long), part: { index: 0, start: 0, end: 4000 }, eventId: 'c'.repeat(64) } } : null;
    await initializeSession(identity, { version: 'local-raw-cursor-v1', sessionKey: identity.sessionKey,
      wireSessionId: identity.wireSessionId, authorityCommitment: identity.authorityCommitment,
      epoch: 0, offset: at, issuedOrdinal: attempted ? 1 : 0, source: await cursorSource(identity, opened, at),
      selection: { ownSkillTurn, awaitingUserBoundary: ownSkillTurn }, pending, blockedReason });
  } finally { await opened.close(); }

  const readCursor = async () => JSON.parse(await readFile(identity.cursorPath, 'utf8'));
  const readCount = async () => {
    const text = await readFile(join(identity.directory, identity.sessionKey + '.record-limit.json'), 'utf8')
      .catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    return text === null ? 0 : JSON.parse(text).skippedOverLimitRecords;
  };
  async function run() {
    const cursor = await readSession(identity, options.authority.client);
    const bytes = sourceBudget(operation);
    const opened = await openWorkerSource(context, operation, bytes);
    try {
      await verifyCursorSource(identity, opened, cursor);
      return await advanceCapture({ options, identity, context, opened, cursor, operation, bytes,
        dispatch: (selection, message, recovering) => dispatchCapture(service, scope, selection, message, operation.signal, recovering) });
    } finally { await opened.close(); }
  }
  return { run, readCursor, readCount, calls,
    rows: () => db.prepare('SELECT message FROM captured ORDER BY rowid').all().map(row => row.message),
    append: value => appendFile(context.sourcePath, value),
    stateRows: async () => Promise.all((await readdir(identity.directory)).map(name => readFile(join(identity.directory, name), 'utf8'))),
  };
}

function contents(f) { return f.rows().map(row => JSON.parse(row).content); }

test('core-local skips one over-limit user record and captures A, B and C on the same run', supported, async t => {
  const transcript = a + overLimit + b + c;
  const f = await fixture(t, transcript);
  const first = await f.run();
  const afterFirst = await f.readCursor();
  const firstCount = await f.readCount();
  const second = await f.run();
  assert.deepEqual(contents(f), ['Message A', 'Message B', 'Message C'],
    `capture outcomes ${first.status}/${second.status}, cursor block ${afterFirst.blockedReason}`);
  assert.equal(first.status, 'progress');
  assert.equal(second.status, 'ready');
  assert.equal(afterFirst.offset, Buffer.byteLength(transcript));
  assert.equal(afterFirst.issuedOrdinal, 3);
  assert.equal(afterFirst.blockedReason, null);
  assert.deepEqual(await f.readCursor(), afterFirst);
  assert.equal(firstCount, 1);
  assert.equal(await f.readCount(), 1);
  assert.deepEqual(f.calls.map(call => call.messages[0].id), ['a', 'b', 'c']);
  for (const row of [...f.calls.map(call => JSON.stringify(call)), ...f.rows(), ...await f.stateRows()]) {
    for (const character of new Set(long)) assert.equal(row.includes(character), false);
  }
});

test('a pre-upgrade record_limit cursor re-evaluates the same offset and crosses the user boundary', supported, async t => {
  const f = await fixture(t, a + overLimit + b + c, { at: Buffer.byteLength(a), blockedReason: 'record_limit', ownSkillTurn: true });
  const outcome = await f.run();
  assert.deepEqual(contents(f), ['Message B', 'Message C'], `capture outcome ${outcome.status}/${outcome.reason}`);
  assert.equal(outcome.status, 'progress');
  assert.equal(await f.readCount(), 1);
  const cursor = await f.readCursor();
  assert.equal(cursor.blockedReason, null);
  assert.deepEqual(cursor.selection, { ownSkillTurn: false, awaitingUserBoundary: false });
});

for (const [blockedReason, attempted] of [['record_limit', true], ['source_changed', false]]) {
  test(`keeps the ${blockedReason} block${attempted ? ' when a dispatch was already attempted' : ''}`, supported, async t => {
    const f = await fixture(t, a + overLimit + b, { at: Buffer.byteLength(a), blockedReason, attempted });
    const before = await f.readCursor();
    assert.deepEqual(await f.run(), { status: 'blocked', reason: blockedReason });
    assert.deepEqual(await f.readCursor(), before);
    assert.equal(await f.readCount(), 0);
    assert.deepEqual(f.calls, []);
  });
}

test('20,000 UTF-16 units still fit in a single dispatch', supported, async t => {
  const text = '🧪'.repeat(10_000);
  const f = await fixture(t, record('at-limit', text));
  assert.equal((await f.run()).status, 'progress');
  assert.deepEqual(contents(f), [text]);
  assert.equal(await f.readCount(), 0);
});

test('a raw record with a delimiter just past the byte limit is skipped', supported, async t => {
  const recordWithoutPadding = record('raw-limit', 'Synthetic raw record');
  const padding = ' '.repeat(RECORD_LIMIT + 1 - Buffer.byteLength(recordWithoutPadding));
  const f = await fixture(t, record('raw-limit', 'Synthetic raw record', 'user', padding) + b, { ownSkillTurn: true });
  assert.equal((await f.run()).status, 'progress');
  assert.deepEqual(contents(f), ['Message B']);
  assert.equal(await f.readCount(), 1);
  assert.equal((await f.readCursor()).blockedReason, null);
});

test('a record without a delimiter in the bounded scan stays blocked at its starting offset', supported, async t => {
  const f = await fixture(t, ' '.repeat(RECORD_LIMIT + 1) + '\n' + b);
  assert.deepEqual(await f.run(), { status: 'blocked', reason: 'record_limit' });
  assert.equal(await f.readCount(), 0);
  assert.equal((await f.readCursor()).offset, 0);
  assert.equal((await f.readCursor()).blockedReason, 'record_limit');
  assert.deepEqual(f.calls, []);
});

test('a short incomplete tail can finish on the next run', supported, async t => {
  const f = await fixture(t, a + b.slice(0, -1));
  assert.deepEqual(await f.run(), { status: 'waiting', reason: 'partial_record' });
  assert.equal((await f.readCursor()).offset, Buffer.byteLength(a));
  await f.append('\n' + c);
  assert.equal((await f.run()).status, 'progress');
  assert.deepEqual(contents(f), ['Message A', 'Message B', 'Message C']);
  assert.equal(await f.readCount(), 0);
});
