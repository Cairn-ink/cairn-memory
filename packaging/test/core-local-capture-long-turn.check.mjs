import assert from 'node:assert/strict';
import { writeSync, openSync, closeSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { privateDirectory, withWriteObserver } from '../../integrations/client/private-state.mjs';
import { FORMAT } from '../../integrations/codex/parser.mjs';
import { dispatchCapture } from '../core-local/capture-dispatch.mjs';
import { advanceCapture } from '../core-local/capture-progress.mjs';
import { RECORD_LIMIT, cursorSource, openWorkerSource, sourceBudget, verifyCursorSource } from '../core-local/capture-source.mjs';
import { bindRoot, initializeSession, loadIdentity, readSession } from '../core-local/capture-state.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const sessionId = 'synthetic-session', scope = { owner: 'synthetic-owner', namespace: 'project\0synthetic-project' };
const line = row => JSON.stringify(row) + '\n';
const header = line({ type: 'session_meta', payload: { id: sessionId, source: 'cli', cli_version: '0.157.1', history_mode: 'paginated' } });
const item = (id, user, text) => line({ type: 'event_msg', payload: { type: 'item_completed', thread_id: sessionId, turn_id: 'turn',
  item: { id, type: user ? 'UserMessage' : 'AgentMessage', content: [{ type: user ? 'text' : 'Text', text }] } } });
const formats = {
  'claude-code': {
    said: (id, user, text) => line({ type: user ? 'user' : 'assistant', uuid: id, message: { content: [{ type: 'text', text }] } }),
    tool: (text = 'ok') => line({ type: 'user', uuid: 'tool', toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: text }] } }),
  },
  codex: { said: item, tool: (text = 'ok') => line({ type: 'response_item', payload: { type: 'function_call_output', output: text } }) },
};
const turn = ({ said, tool }, n, lines) => said(`q${n}`, true, `Question ${n}`) + tool().repeat(lines - 2) + said(`a${n}`, false, `Answer ${n}`);
const texts = (...numbers) => numbers.flatMap(n => [`Question ${n}`, `Answer ${n}`]);

async function session(t, client = 'claude-code') {
  const { path } = createTestWorkspace(t, { prefix: 'core-local-long-turn-' });
  const installation = join(path, 'capture', client), start = client === 'codex' ? header : '';
  const options = { stateRoot: join(installation, 'state'), identityKeyPath: join(installation, 'identity.key'), authority: { client,
    namespace: { projectId: 'synthetic-project' }, storeId: 'synthetic-store', targetId: 'synthetic-target', expectedNamespaceGeneration: 'initial' } };
  const context = { sessionId, sourcePath: join(path, 'transcript.jsonl'), pluginRoot: path,
    formatAuthority: client === 'codex' ? { format: FORMAT, sessionId, creatorVersion: '0.157.1', qualifiedCreatorVersion: null } : null };
  let clock = 0, onSaved = () => {};
  const operation = { signal: new AbortController().signal, check() {}, remaining: () => 155_000 - clock };
  const saved = new Map(), service = {
    enqueueCapture(_scope, { eventId, messages: [message] }) {
      const status = saved.has(eventId) ? 'duplicate' : 'accepted';
      if (status === 'duplicate') assert.deepEqual(message, saved.get(eventId));
      saved.set(eventId, message);
      onSaved(message);
      return { status };
    },
    captureStatus: () => ({ status: 'done' }), runCapture: () => ({ status: 'done', result: {} }),
  };
  await mkdir(dirname(options.stateRoot), { recursive: true, mode: 0o700 });
  await privateDirectory(options.stateRoot);
  await writeFile(options.identityKeyPath, '1'.repeat(64), { mode: 0o600 });
  await writeFile(context.sourcePath, start, { mode: 0o600 });
  const identity = await loadIdentity(options, context, operation), offset = Buffer.byteLength(start);
  await bindRoot(options, identity, true, operation);
  const opened = await openWorkerSource(context, operation, sourceBudget(operation));
  await initializeSession(identity, { version: 'local-raw-cursor-v1', sessionKey: identity.sessionKey, wireSessionId: identity.wireSessionId,
    authorityCommitment: identity.authorityCommitment, epoch: 0, offset, issuedOrdinal: 0, source: await cursorSource(identity, opened, offset),
    selection: client === 'codex' ? {} : { ownSkillTurn: false, awaitingUserBoundary: false }, pending: null, blockedReason: null });
  await opened.close();
  // One Stop or PreCompact event.
  async function stop(bytes = sourceBudget(operation)) {
    const cursor = await readSession(identity, client), source = await openWorkerSource(context, operation, bytes);
    try {
      await verifyCursorSource(identity, source, cursor);
      return await advanceCapture({ options, identity, context, opened: source, cursor, operation, bytes,
        dispatch: (selection, message, recovering) => dispatchCapture(service, scope, selection, message, operation.signal, recovering) });
    } finally { await source.close(); }
  }
  return { stop, operation, identity, source: context.sourcePath, whenSaved: work => { onSaved = work; }, tick: ms => { clock += ms; },
    say: text => appendFile(context.sourcePath, text), size: async () => (await readFile(context.sourcePath)).length,
    cursor: async () => JSON.parse(await readFile(identity.cursorPath, 'utf8')), saved: () => [...saved.values()].map(message => message.content) };
}
async function cursorWrites(s, work, onWrite = () => {}) {
  let writes = 0;
  await withWriteObserver(({ path }) => { if (path === s.identity.cursorPath) onWrite(++writes); }, work);
  return writes;
}

for (const [client, format] of Object.entries(formats)) {
  test(`${client}: a long turn is saved by its own event, once and in order`, supported, async t => {
    const s = await session(t, client);
    for (const n of [1, 2, 3, 4, 5]) {
      await s.say(turn(format, n, 419));
      assert.deepEqual(await s.stop(), { status: 'progress' });
      assert.deepEqual(s.saved(), texts(...[1, 2, 3, 4, 5].slice(0, n)));
      assert.equal((await s.cursor()).offset, await s.size());
    }
    assert.deepEqual(await s.stop(), { status: 'ready' });
  });

  test(`${client}: a turn with more than 32 messages is saved by its own event`, supported, async t => {
    const s = await session(t, client), numbers = Array.from({ length: 24 }, (_, index) => index + 1);
    await s.say(numbers.map(n => turn(format, n, 5)).join(''));
    assert.deepEqual(await s.stop(), { status: 'progress' });
    assert.deepEqual(s.saved(), texts(...numbers));
  });

  test(`${client}: skipped records share cursor writes, so a long turn does not hold the client`, supported, async t => {
    const s = await session(t, client);
    await s.say(turn(format, 1, 419));
    const writes = await cursorWrites(s, () => s.stop());
    // Two for each message and one for each group of skipped records.
    assert.equal(writes, 2 + 2 + 2);
    assert.deepEqual(s.saved(), texts(1));
  });

  test(`${client}: after an event was cut off at any cursor write, the next one saves the rest, once`, supported, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T00:00:00.000Z') });
    const text = turn(format, 1, 300) + turn(format, 2, 70), whole = await session(t, client);
    await whole.say(text);
    const writes = await cursorWrites(whole, () => whole.stop());
    for (let stopAt = 1; stopAt <= writes; stopAt++) {
      const s = await session(t, client);
      await s.say(text);
      await cursorWrites(s, async () => assert.equal((await s.stop()).status, 'blocked'), write => {
        if (write === stopAt) throw new Error('synthetic interruption');
      });
      const { offset } = await s.cursor();
      t.mock.timers.tick(300_000);
      await s.stop();
      assert.deepEqual(s.saved(), texts(1, 2), `interrupted at write ${stopAt}, offset ${offset}`);
      assert.equal((await s.cursor()).offset, await s.size());
    }
  });
}

const { said, tool } = formats['claude-code'];

test('catching up ends after five seconds and the next event goes on', supported, async t => {
  const s = await session(t), numbers = [1, 2, 3, 4, 5, 6];
  for (const n of numbers) await s.say(turn(formats['claude-code'], n, 100));
  s.whenSaved(() => s.tick(1_000));
  assert.deepEqual(await s.stop(), { status: 'waiting', reason: 'work_limit' });
  assert.deepEqual(s.saved(), [...texts(1, 2), 'Question 3']);
  assert.deepEqual(await s.stop(), { status: 'waiting', reason: 'work_limit' });
  assert.equal(s.saved().length, 10);
  assert.deepEqual(await s.stop(), { status: 'progress' });
  assert.deepEqual(s.saved(), texts(...numbers));
});

test('a slow event still saves 32 messages', supported, async t => {
  const s = await session(t), numbers = Array.from({ length: 20 }, (_, index) => index + 1);
  await s.say(numbers.map(n => turn(formats['claude-code'], n, 2)).join(''));
  s.whenSaved(() => s.tick(4_000));
  assert.deepEqual(await s.stop(), { status: 'waiting', reason: 'work_limit' });
  assert.deepEqual(s.saved(), texts(...numbers.slice(0, 16)));
});

test('a slow event still reads 64 records', supported, async t => {
  const s = await session(t);
  await s.say(said('q', true, 'Question 1') + tool().repeat(40) + said('a', false, 'Answer 1') + tool().repeat(40) + said('b', true, 'Question 2'));
  s.whenSaved(() => s.tick(6_000));
  assert.deepEqual(await s.stop(), { status: 'waiting', reason: 'work_limit' });
  assert.deepEqual(s.saved(), texts(1));
  assert.equal((await s.cursor()).offset, Buffer.byteLength(said('q', true, 'Question 1') + tool().repeat(40) + said('a', false, 'Answer 1') + tool().repeat(22)));
});

test('a record that cannot be read blocks at its own position', supported, async t => {
  const s = await session(t), before = said('q', true, 'Question 1') + tool().repeat(30);
  await s.say(before + '{"type":\n' + said('a', false, 'Answer 1'));
  assert.deepEqual(await s.stop(), { status: 'blocked', reason: 'source_unavailable' });
  const { offset, blockedReason } = await s.cursor();
  assert.deepEqual({ offset, blockedReason }, { offset: Buffer.byteLength(before), blockedReason: 'source_unavailable' });
  assert.deepEqual(s.saved(), ['Question 1']);
});

test('a skipped record rewritten before the commit is noticed', supported, async t => {
  const s = await session(t), first = said('q', true, 'Question 1'), other = tool('x'.repeat(80));
  const typed = said('new', true, 'Typed instead').trimEnd().padEnd(other.length - 1) + '\n';
  assert.equal(typed.length, other.length);
  await s.say(first);
  await s.stop();
  await s.say(other.repeat(20));
  const plain = sourceBudget(s.operation);
  let opens = 0;
  const bytes = { get consumed() { return plain.consumed; }, get remaining() { return plain.remaining; }, get exhausted() { return plain.exhausted; }, reader(file) {
    // The second open is the proof before the commit.
    if (++opens === 2) {
      const target = openSync(s.source, 'r+');
      writeSync(target, typed, first.length + 5 * other.length);
      closeSync(target);
    }
    return plain.reader(file);
  } };
  assert.deepEqual(await s.stop(bytes), { status: 'blocked', reason: 'source_changed' });
  assert.equal((await s.cursor()).offset, first.length);
});

test('large records move the cursor in every event, however small its read budget', supported, async t => {
  const s = await session(t);
  await s.say(tool('x'.repeat(600_000)).repeat(9) + said('q', true, 'Question 1'));
  let offset = 0, events = 0;
  for (let result = {}; result.status !== 'ready' && events < 20; events++) {
    let consumed = 0, exhausted = false;
    const limit = 4_500_000;
    result = await s.stop({ get consumed() { return consumed; }, get remaining() { return limit - consumed; }, get exhausted() { return exhausted; }, reader: file => ({
      async read(buffer, at, length, position) {
        if (length > limit - consumed) { exhausted = true; throw Object.assign(new Error('work_limit'), { reason: 'work_limit' }); }
        const read = await file.read(buffer, at, length, position);
        consumed += read.bytesRead;
        return read;
      } }) });
    const next = (await s.cursor()).offset;
    assert.ok(next > offset || result.status === 'ready', `event ${events} ended with ${result.status}/${result.reason} at ${next}`);
    offset = next;
  }
  assert.ok(events > 2, 'the budget ended more than one event');
  assert.deepEqual(s.saved(), ['Question 1']);
});

test('a record just under the size limit is left for the next event, not refused', supported, async t => {
  const s = await session(t), skipped = tool('x'.repeat(50_000)).repeat(8), large = tool('');
  await s.say(skipped + tool('x'.repeat(RECORD_LIMIT - 1000 - large.length)) + said('q', true, 'Question 1'));
  assert.deepEqual(await s.stop(), { status: 'waiting', reason: 'work_limit' });
  assert.equal((await s.cursor()).offset, skipped.length);
  assert.deepEqual(await s.stop(), { status: 'progress' });
  assert.deepEqual(s.saved(), ['Question 1']);
});

test('a Cairn skill turn stays out within a group and across events', supported, async t => {
  const s = await session(t), skill = line({ type: 'user', uuid: 'skill', message: { content: '<command-name>/cairn-memory:pause</command-name>' } });
  await s.say(skill + tool() + said('one', false, 'Paused once.') + tool());
  assert.deepEqual(await s.stop(), { status: 'progress' });
  await s.say(said('two', false, 'Paused twice.') + tool() + said('q', true, 'Question 1') + said('a', false, 'Answer 1'));
  assert.deepEqual(await s.stop(), { status: 'progress' });
  assert.deepEqual(s.saved(), texts(1));
});

test('skipped records are read without a temporary file', supported, async t => {
  const s = await session(t), before = process.env.TMPDIR;
  await s.say(tool('Synthetic tool output').repeat(20));
  process.env.TMPDIR = join(dirname(s.source), 'missing');
  try { assert.deepEqual(await s.stop(), { status: 'progress' }); }
  finally { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; }
  assert.equal((await s.cursor()).offset, await s.size());
});
