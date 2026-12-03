import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { dispatchCapture } from '../core-local/capture-dispatch.mjs';
import { advanceCapture } from '../core-local/capture-progress.mjs';
import { RECORD_LIMIT, cursorSource, openWorkerSource, sourceBudget, verifyCursorSource } from '../core-local/capture-source.mjs';
import { bindRoot, initializeSession, loadIdentity, readSession } from '../core-local/capture-state.mjs';
import { privateDirectory } from '../../integrations/client/private-state.mjs';
import { FORMAT } from '../../integrations/codex/parser.mjs';
import { captureStatus } from '../../packages/setup/lib/local-capture.mjs';
import { executableFor } from '../../packages/setup/lib/local-descriptor.mjs';
import { translator } from '../../packages/setup/lib/messages.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const long = '鮭麺閃'.repeat(6_667);
const record = (id, content, role = 'user', padding = '') =>
  JSON.stringify({ type: role, uuid: id, message: { content } }) + padding + '\n';
const a = record('a', 'Message A');
const overLimit = record('long', long);
const b = record('b', 'Message B', 'assistant');
const c = record('c', 'Message C');
const scope = { owner: 'synthetic-owner', namespace: 'project\0synthetic-project' };
const sessionId = 'synthetic-session';

async function fixture(t, transcript, { at = 0, blockedReason = null, attempted = false, ownSkillTurn = false,
  client = 'claude-code', formatAuthority = null, captureService } = {}) {
  const { path } = createTestWorkspace(t, { prefix: 'core-local-capture-limit-' });
  const installation = join(path, 'capture', client === 'codex' ? 'codex' : 'claude');
  const options = { stateRoot: join(installation, 'state'), identityKeyPath: join(installation, 'identity.key'), authority: {
    client, namespace: { projectId: 'synthetic-project' }, storeId: 'synthetic-store',
    targetId: 'synthetic-target', expectedNamespaceGeneration: 'initial',
  } };
  const context = { sessionId, sourcePath: join(path, 'transcript.jsonl'), pluginRoot: path, formatAuthority };
  const operation = { signal: new AbortController().signal, check() {}, remaining: () => 110_000 };
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE captured (event_id TEXT PRIMARY KEY, message TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO captured VALUES (?, ?)');
  const calls = [];
  const service = captureService ?? {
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
      selection: client === 'codex' ? {} : { ownSkillTurn, awaitingUserBoundary: ownSkillTurn }, pending, blockedReason });
  } finally { await opened.close(); }

  const readCursor = async () => JSON.parse(await readFile(identity.cursorPath, 'utf8'));
  const sidecar = join(identity.directory, identity.sessionKey + '.record-limit.json');
  const readCount = async () => {
    const text = await readFile(sidecar, 'utf8')
      .catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    return text === null ? 0 : JSON.parse(text).skippedOverLimitRecords;
  };
  let bytesRead;
  async function run() {
    const cursor = await readSession(identity, options.authority.client);
    const bytes = sourceBudget(operation);
    const opened = await openWorkerSource(context, operation, bytes);
    try {
      await verifyCursorSource(identity, opened, cursor);
      return await advanceCapture({ options, identity, context, opened, cursor, operation, bytes,
        dispatch: (selection, message, recovering) => dispatchCapture(service, scope, selection, message, operation.signal, recovering) });
    } finally {
      bytesRead = bytes.consumed;
      await opened.close();
    }
  }
  return { root: path, run, readCursor, readCount, calls, bytesRead: () => bytesRead,
    writeSidecar: text => writeFile(sidecar, text, { mode: 0o600 }),
    rows: () => db.prepare('SELECT message FROM captured ORDER BY rowid').all().map(row => row.message),
    append: value => appendFile(context.sourcePath, value),
    stateRows: async () => Promise.all((await readdir(identity.directory)).map(name => readFile(join(identity.directory, name), 'utf8'))),
  };
}

function contents(f) { return f.rows().map(row => JSON.parse(row).content); }

test('a 4,000,000-character paste is skipped and B is captured within one run', supported, async t => {
  const line = 'A big synthetic paste: no secrets - just text.\n';
  const paste = record('paste', line.repeat(Math.ceil(4_000_000 / line.length)).slice(0, 4_000_000));
  // Keep the final cursor anchor entirely inside B.
  const afterPaste = record('b', 'Message B', 'assistant', ' '.repeat(4096));
  const f = await fixture(t, a + paste + afterPaste);
  const start = performance.now();
  const first = await f.run();
  const elapsedMs = Math.round(performance.now() - start);
  const captured = f.calls.map(call => call.messages[0].id);
  t.diagnostic(`first run: ${first.status}/${first.reason ?? 'none'}, ${elapsedMs} ms, captured ${captured.join(',')}`);
  assert.deepEqual(captured, ['a', 'b']);
  assert.equal(first.status, 'progress');
  assert.equal(await f.readCount(), 1);

  const second = await f.run();
  t.diagnostic(`second run: ${second.status}, ${f.bytesRead()} source bytes`);
  assert.equal(second.status, 'ready');
  assert.equal(f.bytesRead(), 4096);
  assert.deepEqual(f.calls.map(call => call.messages[0].id), captured);
  assert.equal(await f.readCount(), 1);
});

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
  const second = await f.run();
  const repeatCount = await f.readCount();
  t.diagnostic(`upgrade: ${outcome.status} count 1; then ${second.status} count ${repeatCount}, ${f.bytesRead()} source bytes`);
  assert.equal(second.status, 'ready');
  assert.equal(repeatCount, 1);
  assert.equal(f.bytesRead(), 4096);
  assert.deepEqual(await f.readCursor(), cursor);
  assert.deepEqual(contents(f), ['Message B', 'Message C']);
});

for (const [blockedReason, attempted] of [['record_limit', true], ['source_unavailable', true], ['source_changed', false]]) {
  test(`keeps the ${blockedReason} block${attempted ? ' when a dispatch was already attempted' : ''}`, supported, async t => {
    const f = await fixture(t, a + overLimit + b, { at: Buffer.byteLength(a), blockedReason, attempted });
    const before = await f.readCursor();
    assert.deepEqual(await f.run(), { status: 'blocked', reason: blockedReason });
    assert.deepEqual(await f.readCursor(), before);
    assert.equal(await f.readCount(), 0);
    assert.deepEqual(f.calls, []);
  });
}

test('19,999 and 20,000 selected UTF-16 units each fit in a single dispatch', supported, async t => {
  const atLimit = '🧪'.repeat(10_000);
  const underLimit = atLimit.slice(2) + 'x';
  const f = await fixture(t, record('under-limit', underLimit) + record('at-limit', atLimit));
  assert.equal((await f.run()).status, 'progress');
  assert.deepEqual(contents(f), [underLimit, atLimit]);
  assert.equal(await f.readCount(), 0);
});

test('20,001 selected units are skipped even when redaction would shorten them', supported, async t => {
  const token = 'sk-' + 'A'.repeat(19_998);
  const f = await fixture(t, record('long-token', token) + b);
  assert.equal((await f.run()).status, 'progress');
  assert.deepEqual(contents(f), ['Message B']);
  assert.equal(await f.readCount(), 1);
});

test('19,999 units that grow when redacted still reach the Core SQLite archive', supported, async t => {
  const { MAX_REDACTED_MESSAGE_UNITS } = await import('../core-local/capture-source.mjs');
  const { localClock } = await import('../core-local/local-provider.mjs');
  const { createMemoryService } = await import('../../packages/core/src/service/index.mjs');
  const { openSqliteAdapter } = await import('../../packages/adapter-sqlite/src/adapter.mjs');
  const database = join(createTestWorkspace(t).path, 'core.sqlite');
  const storage = await openSqliteAdapter(database);
  t.after(() => storage.close());
  const deps = { storage, clock: localClock, tokens: { countTokens: () => 0 }, gate: { assertOpen() {} },
    model: null, embedder: null, config: { rawCapture: { enabled: true } } };
  const service = createMemoryService({ ...deps, captureMessageMaxUnits: MAX_REDACTED_MESSAGE_UNITS });
  const text = 'password=ABCDEFGH '.repeat(1111) + 'x';
  const redacted = 'password=[REDACTED] '.repeat(1111) + 'x';
  assert.equal(text.length, 19_999);
  assert.equal(redacted.length, 22_221);
  const f = await fixture(t, record('growing', text), { captureService: service });
  const outcome = await f.run();
  assert.equal(outcome.status, 'progress', outcome.reason);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const archived = JSON.parse(db.prepare('SELECT content FROM cairn_raw_messages').get().content);
    assert.equal(archived.length, redacted.length);
    assert.ok(archived === redacted, 'the archive contains the entire redacted message');
  } finally { db.close(); }
  assert.equal(await f.readCount(), 0);
  const defaultService = createMemoryService(deps);
  await assert.rejects(defaultService.enqueueCapture(scope, {
    client: 'claude-code', sessionId, eventId: 'default-limit',
    messages: [{ id: 'growing', role: 'user', occurredAtMs: null, content: redacted }],
  }), { code: 'invalid_input' });
});

test('Codex skips an over-limit user record and captures the later assistant and user records', supported, async t => {
  const creatorVersion = '0.157.1';
  const header = JSON.stringify({ type: 'session_meta', payload: { id: sessionId, source: 'cli',
    cli_version: creatorVersion, history_mode: 'paginated' } }) + '\n';
  const codexRecord = (id, text, user = true) => JSON.stringify({ type: 'event_msg', payload: {
    type: 'item_completed', thread_id: sessionId, turn_id: 'synthetic-turn', item: {
      id, type: user ? 'UserMessage' : 'AgentMessage', content: [{ type: user ? 'text' : 'Text', text }],
    },
  } }) + '\n';
  const followup = codexRecord('assistant', 'Message B', false) + codexRecord('user', 'Message C');
  const transcript = header + codexRecord('long', long) + followup;
  const f = await fixture(t, transcript, { client: 'codex', at: Buffer.byteLength(header),
    formatAuthority: { format: FORMAT, sessionId, creatorVersion, qualifiedCreatorVersion: null } });
  const outcome = await f.run();
  assert.equal(outcome.status, 'progress', outcome.reason);
  assert.deepEqual(contents(f), ['Message B', 'Message C']);
  assert.equal((await f.readCursor()).offset, Buffer.byteLength(transcript));
  assert.equal(await f.readCount(), 1);
});

test('corrupt skip counts reset and capture status shows only a nonzero count', supported, async t => {
  const f = await fixture(t, a + overLimit + b);
  const engineId = '0.6.6-0123456789ab';
  await writeFile(join(f.root, 'capture-settings.json'), JSON.stringify({ version: 1, clients: {
    claude: { enabled: true, noticed: true, engineId, node: process.execPath },
  } }), { mode: 0o600 });
  const engine = dirname(dirname(executableFor(f.root, engineId)));
  const cli = join(engine, 'integrations/client/raw/local-setup-cli.mjs');
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(cli, 'console.log(JSON.stringify({status: "active"}));\n');
  async function status(lang) {
    const lines = [];
    await captureStatus(f.root, 'claude', { env: { HOME: f.root }, t: translator(lang), write: line => lines.push(line) });
    assert.equal(lines.length, 1);
    return lines[0];
  }
  const withoutCount = 'Claude Code local capture: on (on). Raw cap: 200,000,000 bytes.';
  assert.equal(await status('en'), withoutCount);
  assert.equal((await f.run()).status, 'progress');
  assert.equal(await f.readCount(), 1);
  assert.equal(await status('en'), withoutCount + ' Over-limit records skipped: 1.');
  assert.equal(await status('zh'), 'Claude Code 本機擷取：on（on）。Raw 上限：200,000,000 bytes。 超過大小上限而略過的紀錄：1 筆。');

  await f.writeSidecar('{broken');
  assert.equal(await status('en'), withoutCount);
  await f.append(overLimit + c);
  assert.equal((await f.run()).status, 'progress');
  assert.equal(await f.readCount(), 1);
  assert.equal(await status('en'), withoutCount + ' Over-limit records skipped: 1.');
  assert.deepEqual(contents(f), ['Message A', 'Message B', 'Message C']);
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

test('a pre-upgrade source_unavailable cursor with an available source resumes once and captures the session', supported, async t => {
  const f = await fixture(t, a + b + c, { blockedReason: 'source_unavailable' });
  const outcome = await f.run();
  assert.equal(outcome.status, 'progress', `capture outcome ${outcome.status}/${outcome.reason}`);
  assert.deepEqual(contents(f), ['Message A', 'Message B', 'Message C']);
  const cursor = await f.readCursor();
  assert.equal(cursor.blockedReason, null);
  assert.equal(await f.readCount(), 0);
  assert.deepEqual(await f.run(), { status: 'ready' });
  assert.deepEqual(contents(f), ['Message A', 'Message B', 'Message C']);
});

test('a record without a delimiter in the bounded scan stays blocked at its starting offset', supported, async t => {
  const f = await fixture(t, ' '.repeat(RECORD_LIMIT + 1) + '\n' + b, { blockedReason: 'record_limit' });
  const blocked = { status: 'blocked', reason: 'record_limit' };
  assert.deepEqual(await f.run(), blocked);
  const firstBytes = f.bytesRead();
  assert.equal(firstBytes, RECORD_LIMIT + 1);
  const cursor = await f.readCursor();
  assert.deepEqual(await f.run(), blocked);
  t.diagnostic(`undelimited legacy block: ${firstBytes} source bytes on recheck, ${f.bytesRead()} on repeat`);
  assert.equal(f.bytesRead(), 0);
  assert.deepEqual(await f.readCursor(), cursor);
  assert.equal(await f.readCount(), 0);
  assert.equal(cursor.offset, 0);
  assert.equal(cursor.blockedReason, 'record_limit');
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
