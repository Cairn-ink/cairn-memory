import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { privateDirectory, withWriteObserver } from '../../integrations/client/private-state.mjs';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import { FORMAT } from '../../integrations/codex/parser.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { dispatchCapture } from '../core-local/capture-dispatch.mjs';
import { hookSelection } from '../core-local/capture-input.mjs';
import { restOfTurn } from '../core-local/capture-look-ahead.mjs';
import { advanceCapture } from '../core-local/capture-progress.mjs';
import { cursorSource, openWorkerSource, sourceBudget, verifyCursorSource } from '../core-local/capture-source.mjs';
import { bindRoot, initializeSession, loadIdentity, readSession } from '../core-local/capture-state.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const sessionId = 'synthetic-session', scope = { owner: 'synthetic-owner', namespace: 'project\0synthetic-project' };
const line = row => JSON.stringify(row) + '\n';
let count = 0;
const id = () => `synthetic-${++count}`;
const item = (turn, value) => line({ type: 'event_msg', payload: { type: 'item_completed', thread_id: sessionId, turn_id: turn, item: { id: id(), ...value } } });
const event = (type, turn) => line({ type: 'event_msg', payload: { type, turn_id: turn } });

// The records that the real clients write, in their order.
const formats = {
  'claude-code': {
    ask: (turn, text) => line({ type: 'user', uuid: id(), promptId: turn, promptSource: 'typed', message: { role: 'user', content: text } }),
    call: (turn, tool, { result = 'done', server = 'cairn-local' } = {}) => {
      const use = id();
      return line({ type: 'assistant', uuid: id(), message: { role: 'assistant', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: use, name: `mcp__${server}__${tool}`, input: { memoryId: 'm' } }] } }) +
        line({ type: 'user', uuid: id(), promptId: turn, toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: use, content: result }] } });
    },
    say: (_turn, text, goesOn = false) => line({ type: 'assistant', uuid: id(), message: { role: 'assistant', stop_reason: goesOn ? 'tool_use' : 'end_turn', content: [{ type: 'text', text }] } }),
    end: () => line({ type: 'system', subtype: 'turn_duration' }),
  },
  codex: {
    ask: (turn, text) => event('task_started', turn) + item(turn, { type: 'UserMessage', content: [{ type: 'text', text }] }),
    call: (turn, tool, { result = 'done', server = 'cairn-local', status = 'completed' } = {}) =>
      line({ type: 'response_item', payload: { type: 'function_call', name: tool, namespace: `mcp__${server}`, arguments: '{}' } }) +
      line({ type: 'response_item', payload: { type: 'function_call_output', output: result } }) +
      item(turn, { type: 'McpToolCall', server, tool, arguments: {}, status, result: { content: result } }),
    say: (turn, text, goesOn = false) => item(turn, { type: 'AgentMessage', phase: goesOn ? 'commentary' : 'final_answer', content: [{ type: 'Text', text }] }),
    end: turn => event('task_complete', turn),
  },
};
const header = line({ type: 'session_meta', payload: { id: sessionId, source: 'cli', cli_version: '0.157.1', history_mode: 'paginated' } });

async function session(t, client) {
  const { path } = createTestWorkspace(t, { prefix: 'core-local-forget-turn-' });
  const installation = join(path, 'capture', client), start = client === 'codex' ? header : '';
  const options = { directory: join(installation, 'core-1'), stateRoot: join(installation, 'state'), identityKeyPath: join(installation, 'identity.key'), authority: { client,
    namespace: { projectId: 'synthetic-project' }, storeId: 'synthetic-store', targetId: 'synthetic-target', expectedNamespaceGeneration: 'initial' } };
  const context = { sessionId, sourcePath: join(path, 'transcript.jsonl'), pluginRoot: path,
    formatAuthority: client === 'codex' ? { format: FORMAT, sessionId, creatorVersion: '0.157.1', qualifiedCreatorVersion: null } : null };
  const operation = { signal: new AbortController().signal, check() {}, remaining: () => 155_000 };
  const saved = new Map(), service = {
    enqueueCapture(_scope, { eventId, messages: [message] }) {
      const status = saved.has(eventId) ? 'duplicate' : 'accepted';
      saved.set(eventId, message.content);
      return { status };
    },
    captureStatus: () => ({ status: 'done' }), runCapture: () => ({ status: 'done', result: {} }),
  };
  await mkdir(dirname(options.stateRoot), { recursive: true, mode: 0o700 });
  await privateDirectory(options.stateRoot);
  await privateDirectory(options.directory);
  await writeFile(options.identityKeyPath, '1'.repeat(64), { mode: 0o600 });
  await writeFile(context.sourcePath, start, { mode: 0o600 });
  const identity = await loadIdentity(options, context, operation), offset = Buffer.byteLength(start);
  await bindRoot(options, identity, true, operation);
  const opened = await openWorkerSource(context, operation, sourceBudget(operation));
  await initializeSession(identity, { version: 'local-raw-cursor-v1', sessionKey: identity.sessionKey, wireSessionId: identity.wireSessionId,
    authorityCommitment: identity.authorityCommitment, epoch: 0, offset, issuedOrdinal: 0, source: await cursorSource(identity, opened, offset),
    selection: client === 'codex' ? {} : { ownSkillTurn: false, awaitingUserBoundary: false }, pending: null, blockedReason: null });
  await opened.close();
  // `turn` is the ID of the turn whose Stop event this is. PreCompact comes with null.
  async function hook(turn) {
    const bytes = sourceBudget(operation), cursor = await readSession(identity, client), source = await openWorkerSource(context, operation, bytes);
    try {
      await verifyCursorSource(identity, source, cursor);
      return await advanceCapture({ options, identity, context, opened: source, cursor, operation, bytes, endedTurn: turn,
        dispatch: (selection, message, recovering) => dispatchCapture(service, scope, selection, message, operation.signal, recovering) });
    } finally { await source.close(); }
  }
  return { ...formats[client], hook, directory: options.directory, write: (...rows) => appendFile(context.sourcePath, rows.join('')), saved: () => [...saved.values()],
    cursorPath: identity.cursorPath, skipped: () => readFile(join(identity.directory, identity.sessionKey + '.record-limit.json'), 'utf8').catch(() => null), size: async () => (await readFile(context.sourcePath)).length,
    offset: async () => JSON.parse(await readFile(identity.cursorPath, 'utf8')).offset };
}
const plain = (s, turn) => s.ask(turn, `Ask ${turn}`) + s.call(turn, 'read_memory_context') + s.say(turn, `Answer ${turn}`) + s.end(turn);
const forgets = (s, turn, tool = 'forget_memory', options) => s.ask(turn, 'Forget that the violet office moves.') + s.say(turn, 'Looking for the violet office.', true) +
  s.call(turn, 'inspect_memory') + s.call(turn, tool, options) + s.say(turn, 'The violet office is forgotten.');
const both = turn => [`Ask ${turn}`, `Answer ${turn}`];
// The same records when somebody else than the person at the keyboard sent the prompt. A program is what runs
// `claude -p --resume` or `codex exec resume`; VS Code is a person, although Claude Code calls the prompt "sdk" there, too.
const sentBy = ({ entrypoint, trigger }) => rows => rows.split('\n').filter(Boolean).map(text => {
  const row = JSON.parse(text);
  if (row.message) Object.assign(row, { entrypoint }, row.promptSource && { promptSource: 'sdk' });
  if (row.payload?.type === 'task_started') row.payload.turn_attribution = { turn_id: row.payload.turn_id, turn_trigger: trigger };
  return line(row);
}).join('');
const program = sentBy({ entrypoint: 'sdk-cli', trigger: 'exec' }), editor = sentBy({ entrypoint: 'claude-vscode', trigger: 'user' });
// A user record that Claude Code writes itself.
const note = (turn, content, flags) => line({ type: 'user', uuid: id(), promptId: turn, ...flags, message: { role: 'user', content } });
// Every turn that the look-ahead finds in these records: what happens to it, and what was said in it, without the
// records that a program wrote into it.
async function turns(client, records, { endedTurn } = { endedTurn: null }) {
  const text = Buffer.from(records), found = [];
  const file = { read: async (buffer, at, length, position) => ({ bytesRead: text.copy(buffer, at, position, position + length) }) };
  for (let start = 0, last = false; !last;) {
    const turn = await restOfTurn({ client, file, start, end: text.length, endedTurn }, { limits: { deadlineMs: 60_000 } });
    let said = '';
    for (const record of text.subarray(start, turn.end).toString().split(/(?<=\n)/u)) {
      if (!turn.apart.has(start)) said += record;
      start += Buffer.byteLength(record);
    }
    found.push([turn.out ? 'out' : turn.open ? 'open' : 'saved', ...said.match(/\b(?:Ask|Answer) [\w-]+/gu) ?? []]);
    ({ last } = turn);
  }
  return found;
}

for (const client of Object.keys(formats)) {
  test(`${client}: nothing is saved of a turn that forgets or corrects a memory`, supported, async t => {
    const s = await session(t, client);
    await s.write(plain(s, 'a'));
    assert.deepEqual(await s.hook('a'), { status: 'progress' });
    const expected = both('a'), turns = [['forget_memory'], ['correct_memory'], ['forget_memory', { status: 'failed', result: 'error' }],
      ['forget_memory', { server: 'plugin_cairn-memory_cairn' }], ['forget_in_cairn', { server: 'another-name' }]];
    for (const [index, [tool, options]] of turns.entries()) {
      const turn = `edit-${index}`, next = `next-${index}`;
      await s.write(forgets(s, turn, tool, options));
      await s.hook(turn);
      assert.deepEqual(s.saved(), expected, `${tool} ${JSON.stringify(options)}`);
      await s.write(s.end(turn), plain(s, next));
      assert.deepEqual(await s.hook(next), { status: 'progress' });
      expected.push(...both(next));
      assert.deepEqual(s.saved(), expected);
      assert.equal(await s.offset(), await s.size());
    }
  });

  test(`${client}: a turn that only names such a tool is saved`, supported, async t => {
    const s = await session(t, client), text = 'What does forget_memory do? "name":"mcp__cairn-local__forget_memory"';
    await s.write(s.ask('a', text), s.call('a', 'find_memory_candidates', { result: '{"type":"McpToolCall","tool":"forget_memory"}' }), s.say('a', text + ' It forgets.'));
    assert.deepEqual(await s.hook('a'), { status: 'progress' });
    assert.deepEqual(s.saved(), [text, text + ' It forgets.']);
  });

  for (const [name, turn] of [['the end of an earlier turn', 'a'], ['a compaction', null]]) {
    test(`${client}: at ${name}, a turn that goes on is left for its own end`, supported, async t => {
      const s = await session(t, client);
      await s.write(plain(s, 'a'), s.ask('b', 'Forget the violet office.'), s.say('b', 'Looking.', true), s.call('b', 'inspect_memory'));
      await s.hook(turn);
      assert.deepEqual(s.saved(), both('a'));
      await s.write(s.call('b', 'forget_memory'), s.say('b', 'The violet office is forgotten.'));
      await s.hook('b');
      assert.deepEqual(s.saved(), both('a'));
      await s.write(s.end('b'), s.ask('c', 'Ask c'), s.call('c', 'inspect_memory'));
      await s.hook(turn);
      assert.deepEqual(s.saved(), both('a'));
      await s.write(s.say('c', 'Answer c'));
      await s.hook('c');
      assert.deepEqual(s.saved(), [...both('a'), ...both('c')]);
    });
  }

  test(`${client}: a turn that a program ran is never saved, and nothing around it is lost`, supported, async t => {
    const s = await session(t, client);
    await s.write(plain(s, 'a'), program(plain(s, 'machine-1')));
    // The conversation is opened again before the person writes.
    assert.deepEqual(await s.hook(null), { status: 'progress' });
    assert.deepEqual(s.saved(), both('a'));
    await s.write(plain(s, 'b'));
    assert.deepEqual(await s.hook('b'), { status: 'progress' });
    assert.deepEqual(s.saved(), [...both('a'), ...both('b')]);
    // This time the person's turn was not saved before the program came, and the second program was stopped half way.
    await s.write(plain(s, 'c'), program(plain(s, 'machine-2')), program(s.ask('machine-3', 'Ask machine-3') + s.say('machine-3', 'Half', true)),
      plain(s, 'd'));
    assert.deepEqual(await s.hook('d'), { status: 'progress' });
    assert.deepEqual(s.saved(), ['a', 'b', 'c', 'd'].flatMap(both));
    assert.equal(await s.offset(), await s.size());
  });

  test(`${client}: a turn that the person sent from an editor is saved`, supported, async t => {
    const s = await session(t, client);
    await s.write(editor(plain(s, 'a')));
    assert.deepEqual(await s.hook('a'), { status: 'progress' });
    assert.deepEqual(s.saved(), both('a'));
  });

  test(`${client}: what the assistant adds to such a turn later is not saved either`, supported, async t => {
    const s = await session(t, client);
    await s.write(forgets(s, 'a'));
    await s.hook('a');
    // Another hook asked for more, so the client went on with the same turn.
    await s.write(s.say('a', 'As I said, the violet office is gone.'));
    await s.hook('a');
    assert.deepEqual(s.saved(), []);
    await s.write(s.end('a'), plain(s, 'b'));
    await s.hook('b');
    assert.deepEqual(s.saved(), both('b'));
  });

  test(`${client}: after an event was cut off at any cursor write, such a turn still stays out`, supported, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T00:00:00.000Z') });
    async function run(stopAt) {
      const s = await session(t, client);
      let writes = 0;
      await s.write(plain(s, 'a'), program(plain(s, 'machine')), forgets(s, 'b'), s.end('b'), plain(s, 'c'));
      await withWriteObserver(({ path }) => {
        if (path === s.cursorPath && ++writes === stopAt) throw new Error('synthetic interruption');
      }, () => s.hook('c'));
      return { s, writes };
    }
    const { writes } = await run();
    assert.ok(writes > 8);
    for (let stopAt = 1; stopAt <= writes; stopAt++) {
      const { s } = await run(stopAt);
      t.mock.timers.tick(300_000);
      await s.hook('c');
      assert.deepEqual(s.saved(), [...both('a'), ...both('c')], `interrupted at write ${stopAt}`);
      assert.equal(await s.offset(), await s.size());
    }
  });

  test(`${client}: a long turn is left out with one cursor write`, supported, async t => {
    const s = await session(t, client);
    let writes = 0;
    await s.write(forgets(s, 'a'), s.call('a', 'inspect_memory').repeat(400), s.say('a', 'The violet office is forgotten.'), s.end('a'), s.ask('b', 'Ask b'));
    await withWriteObserver(({ path }) => { if (path === s.cursorPath) writes++; }, () => s.hook('a'));
    assert.equal(writes, 1);
    assert.deepEqual(s.saved(), []);
  });

  test(`${client}: a turn larger than one look is judged in parts, but a turn that forgets is followed to its end`, supported, async () => {
    const s = formats[client], large = s.call('a', 'inspect_memory', { result: 'x'.repeat(24_000_000) }), ask = s.ask('a', 'Ask a');
    for (const [first, expected] of [[ask, { last: false, open: false, out: false }], [ask + s.call('a', 'forget_memory'), { last: true, open: true, out: true }]]) {
      const text = Buffer.from(first + large.repeat(3) + s.say('a', 'Answer a', true));
      const file = { read: async (buffer, at, length, position) => ({ bytesRead: text.copy(buffer, at, position, position + length) }) };
      const { end, whole, apart, marks, ...turn } = await restOfTurn({ client, file, start: 0, end: text.length, endedTurn: null }, { limits: { deadlineMs: 60_000 } });
      assert.deepEqual(turn, expected);
      assert.equal(end === text.length, turn.last);
    }
  });
}

for (const client of Object.keys(formats)) {
  test(`${client}: when the file ends inside a record, the turns before it are saved and the event says that it waits`, supported, async t => {
    const s = await session(t, client), waits = { status: 'waiting', reason: 'partial_record' };
    const record = line({ type: 'event_msg', payload: { type: 'token_count' } }), begun = record.slice(0, 9), rest = record.slice(9);
    await s.write(plain(s, 'a'), forgets(s, 'b'), s.end('b'), plain(s, 'c'), s.ask('d', 'Ask d'), begun);
    assert.deepEqual(await s.hook('c'), waits);
    assert.deepEqual(s.saved(), [...both('a'), ...both('c')]);
    await s.write(rest, s.say('d', 'Answer d'), begun);
    assert.deepEqual(await s.hook('d'), waits);
    assert.deepEqual(s.saved(), ['a', 'c', 'd'].flatMap(both));
    await s.write(rest, forgets(s, 'e'), begun);
    assert.deepEqual(await s.hook('e'), waits);
    assert.deepEqual(s.saved(), ['a', 'c', 'd'].flatMap(both));
  });
}

test('claude-code: where a turn begins', supported, async () => {
  const s = formats['claude-code'], person = sentBy({ entrypoint: 'cli' }), tidy = '<command-name>/tidy</command-name>';
  const two = line({ type: 'assistant', message: { content: ['inspect_memory', 'forget_memory'].map(name => ({ type: 'tool_use', name: `mcp__cairn-local__${name}` })) } });
  const forget = (turn, text) => s.call(turn, 'forget_memory') + s.say(turn, text);
  for (const [name, records, expected] of [
    ['an event was cut off before the answer', s.say('a', 'Answer a') + note('b', tidy) + forget('b', 'Answer b'), [['saved', 'Answer a'], ['out', 'Answer b']]],
    ['no record has an ID', s.ask(undefined, 'Ask a') + s.say(undefined, 'Answer a') + note(undefined, tidy) + forget(undefined, 'Answer b'),
      [['saved', ...both('a')], ['out', 'Answer b']]],
    ['the result of a tool has the ID of the next prompt', s.ask('a', 'Ask a') + forget('b', 'Answer a') + s.ask('b', 'Ask b') + s.say('b', 'Answer b'),
      [['out', ...both('a')], ['saved', ...both('b')]]],
    ['the ID changed before a note', s.ask('a', 'Ask a') + s.call('b', 'inspect_memory') + note('b', 'Base directory', { isMeta: true }) + forget('b', 'Answer a'),
      [['out', ...both('a')]]],
    ['a command is sent while the tool that forgets runs', s.ask('a', 'Ask a') + forget('b', 'Answer a') + note('b', tidy) + s.say('b', 'Answer b'), [['out', ...both('a')], ['saved', 'Answer b']]],
    ['a background task ends while the tool that forgets runs', s.ask('a', 'Ask a') + forget('b', 'Answer a') + note('b', '<task-notification>done</task-notification>') + s.say('b', 'Answer b'),
      [['out', ...both('a')], ['saved', 'Answer b']]],
    ['a command that forgets is sent while a tool runs', s.ask('a', 'Ask a') + s.call('b', 'inspect_memory') + s.say('b', 'Answer a') + note('b', tidy) + forget('b', 'Answer b'),
      [['saved', ...both('a')], ['out', 'Answer b']]],
    ['a command has two records', note('a', tidy) + note('a', '<command-message>tidy</command-message>') + forget('a', 'Answer a'), [['out', 'Answer a']]],
    ['a compaction inside the turn', s.ask('a', 'Ask a') + s.call('a', 'inspect_memory') + note('z', 'Summary', { isCompactSummary: true }) + forget('z', 'Answer a'),
      [['out', ...both('a')]]],
    ['another hook asks for more', plain(s, 'a') + note('a', 'Stop hook feedback', { isMeta: true }) + forget('a', 'Answer more'), [['out', ...both('a'), 'Answer more']]],
    ['another hook asks for more, and the turn goes on', plain(s, 'a') + note('a', 'Stop hook feedback', { isMeta: true }), [['open', ...both('a')]]],
    ['two tools in one record', s.ask('a', 'Ask a') + two + s.say('a', 'Answer a'), [['out', ...both('a')]]],
    ['a program writes into the turn', person(s.ask('a', 'Ask a')) + program(s.ask('m', 'Ask m')) + person(s.say('a', 'Answer a')) + program(s.say('m', 'Answer m')),
      [['saved', ...both('a')]]],
    ['a program was at work before the turn', program(s.ask('m', 'Ask m')) + person(s.ask('a', 'Ask a')) + program(s.say('m', 'Answer m')) + person(forget('a', 'Answer a')),
      [['saved'], ['out', ...both('a')]]],
    ['a program writes, and then the turn goes on and forgets', person(plain(s, 'a')) + program(plain(s, 'm')) +
      person(note('a', 'Stop hook feedback', { isMeta: true }) + forget('a', 'Answer more') + plain(s, 'b')), [['out', ...both('a'), 'Answer more'], ['saved', ...both('b')]]],
    ['a program writes into a turn that forgets', person(s.ask('a', 'Ask a')) + program(plain(s, 'm')) + person(forget('a', 'Answer a')), [['out', ...both('a')]]],
    ['a program that forgets writes into the turn', person(s.ask('a', 'Ask a')) + program(s.ask('m', 'Ask m') + forget('m', 'Answer m')) + person(s.say('a', 'Answer a')),
      [['saved', ...both('a')]]],
  ]) assert.deepEqual(await turns('claude-code', records), expected, name);
});

test('codex: where a turn begins', supported, async () => {
  const s = formats.codex, script = { turn_id: 'm', turn_trigger: 'exec' }, items = turn => plain(s, turn).split('\n').slice(1, -2).join('\n') + '\n';
  const stopped = s.ask('a', 'Ask a') + s.call('a', 'forget_memory').split('\n').slice(0, 2).join('\n') + '\n' + event('turn_aborted', 'a');
  for (const [name, records, expected] of [
    ['the start does not name the turn', plain(s, 'a') + line({ type: 'event_msg', payload: { type: 'task_started', turn_attribution: script } }) + items('m') + plain(s, 'b'),
      [['saved', ...both('a')], ['out', ...both('m')], ['saved', ...both('b')]]],
    ['the start and the end have no ID', event('task_started') + items('a') + event('task_complete') + event('task_started') + s.ask('b', 'Ask b').split('\n')[1] + '\n',
      [['saved', ...both('a')], ['open', 'Ask b']]],
    ['the turn was stopped before the item of the call', stopped + plain(s, 'b'), [['out', 'Ask a'], ['saved', ...both('b')]]],
    ['the look begins after the last record that names the turn', s.call('a', 'forget_memory').split('\n').slice(0, 2).join('\n') + '\n' + event('turn_aborted') + plain(s, 'b'),
      [['out'], ['saved', ...both('b')]]],
    ['the call is only in the item', s.ask('a', 'Ask a') + s.call('a', 'forget_memory').split('\n')[2] + '\n' + s.say('a', 'Answer a'), [['out', ...both('a')]]],
    ['an item of an earlier turn comes in the middle', plain(s, 'a') + s.ask('b', 'Ask b') + item('a', { type: 'CommandExecution' }) + s.call('b', 'forget_memory') + s.say('b', 'Answer b'),
      [['saved', ...both('a')], ['out', ...both('b')]]],
    ['the same turn is started twice', s.ask('a', 'Ask a') + event('task_started', 'a') + s.call('a', 'forget_memory') + s.say('a', 'Answer a'), [['out', ...both('a')]]],
    ['the last turn was stopped', s.ask('a', 'Ask a') + event('turn_aborted', 'a'), [['saved', 'Ask a']]],
    ['the client was closed in the middle of a turn, and then a program corrects', s.ask('a', 'Ask a') + program(s.ask('m', 'Ask m') + s.call('m', 'correct_memory') +
      s.say('m', 'Answer m') + s.end('m')) + plain(s, 'b'), [['saved', 'Ask a'], ['out', ...both('m')], ['saved', ...both('b')]]],
  ]) assert.deepEqual(await turns('codex', records), expected, name);
  // The event names the turn that has ended, and the last record belongs to an earlier one.
  const late = plain(s, 'a') + s.ask('b', 'Ask b') + s.say('b', 'Answer b') + item('a', { type: 'CommandExecution' });
  assert.deepEqual(await turns('codex', late, { endedTurn: 'b' }), [['saved', ...both('a')], ['saved', ...both('b')]]);
});

test('claude-code: a program that writes into a turn changes nothing in it', supported, async t => {
  const s = await session(t, 'claude-code'), person = sentBy({ entrypoint: 'cli' }), feedback = turn => note(turn, 'Stop hook feedback', { isMeta: true });
  // Among what the program writes is a record that no reader of messages opens.
  const nested = levels => levels ? { child: nested(levels - 1) } : {}, deep = line({ type: 'user', uuid: id(), toolUseResult: nested(100), message: { role: 'user', content: [] } });
  const during = (turn, rest) => person(s.ask(turn, `Ask ${turn}`)) + program(plain(s, 'm-' + turn) + deep) + person(rest + s.say(turn, `Answer ${turn}`));
  await s.write(during('a', ''), during('b', s.call('b', 'forget_memory')));
  assert.deepEqual(await s.hook('b'), { status: 'progress' });
  assert.deepEqual(s.saved(), both('a'));
  // The turn that forgot had ended. The program comes, and then another hook lets the assistant go on.
  await s.write(program(plain(s, 'machine')), person(feedback('b') + s.say('b', 'As I said, it is forgotten.')));
  await s.hook('b');
  assert.deepEqual(s.saved(), both('a'));
  await s.write(during('c', ''), program(plain(s, 'machine-2')));
  assert.deepEqual(await s.hook('c'), { status: 'progress' });
  assert.deepEqual(s.saved(), [...both('a'), ...both('c')]);
  assert.equal(await s.offset(), await s.size());
  assert.equal(await s.skipped(), null);
});

for (const client of Object.keys(formats)) {
  test(`${client}: a turn that is left out does not go through the temporary folder`, supported, async t => {
    const s = await session(t, client), folder = process.env.TMPDIR;
    await s.write(forgets(s, 'a'), s.end('a'), program(plain(s, 'm')), s.ask('b', 'Ask b'));
    process.env.TMPDIR = '/synthetic/missing';
    try { assert.deepEqual(await s.hook('a'), { status: 'progress' }); } finally { if (folder === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = folder; }
    await s.write(s.say('b', 'Answer b'));
    assert.deepEqual(await s.hook('b'), { status: 'progress' });
    assert.deepEqual(s.saved(), both('b'));
  });
}

test('codex: around a turn that is left out, the replies to a message that could not be read still are not saved', supported, async t => {
  const s = await session(t, 'codex'), unread = turn => event('task_started', turn) + item(turn, { type: 'UserMessage', content: [{ type: 'text', text: `Ask ${turn}` }], moderation: { moderated: true } });
  // Codex went on by itself: this turn has no message of its own.
  const goesOn = turn => event('task_started', turn) + s.say(turn, `Answer ${turn}`) + s.end(turn);
  await s.write(unread('a'), s.call('a', 'forget_memory'), s.say('a', 'Answer a'), s.end('a'), goesOn('b'), plain(s, 'c'));
  assert.deepEqual(await s.hook('c'), { status: 'progress' });
  assert.deepEqual(s.saved(), both('c'));
  await s.write(unread('d'), s.say('d', 'Answer d'), s.end('d'), forgets(s, 'e'), s.end('e'), goesOn('f'));
  assert.deepEqual(await s.hook('f'), { status: 'progress' });
  assert.deepEqual(s.saved(), [...both('c'), 'Answer f']);
  // The turn that is left out has no message, either.
  await s.write(unread('g'), s.say('g', 'Answer g'), s.end('g'), event('task_started', 'h'), s.call('h', 'forget_memory'), s.end('h'), goesOn('i'), plain(s, 'j'));
  assert.deepEqual(await s.hook('j'), { status: 'progress' });
  assert.deepEqual(s.saved(), [...both('c'), 'Answer f', ...both('j')]);
});

test('codex: a message in a form of a later Codex counts in a turn that is left out, and in the warning', supported, async t => {
  const said = { type: 'UserMessage', content: [{ type: 'text', text: 'Later' }] };
  const envelope = change => { const row = JSON.parse(item('a', said)); change(row); return line(row); };
  for (const [name, message, expected] of [['a record', envelope(row => { row.type = 'later'; }), 1], ['an event', envelope(row => { row.payload.type = 'later'; }), 1],
    ['an item', envelope(row => { row.payload.item.type = 'LaterMessage'; }), 1], ['a part', item('a', { type: 'UserMessage', content: [{ type: 'later' }] }), 1],
    ['a message that can be read', item('a', said), 0]]) {
    const s = await session(t, 'codex'), counter = join(s.directory, 'format-skips.json');
    await s.write(event('task_started', 'a'), message, s.call('a', 'correct_memory'), s.say('a', 'Answer a'), s.end('a'), event('task_started', 'b'), s.say('b', 'Answer b'), s.end('b'), plain(s, 'c'));
    assert.deepEqual(await s.hook('c'), { status: 'progress' });
    assert.deepEqual(s.saved(), [...(expected ? [] : ['Answer b']), ...both('c')], name);
    assert.equal(JSON.parse(await readFile(counter, 'utf8').catch(() => '{"count":0}')).count, expected, name);
  }
  // The person says something else in the same turn, and that can be read.
  const s = await session(t, 'codex');
  await s.write(event('task_started', 'a'), envelope(row => { row.type = 'later'; }), item('a', said), s.call('a', 'correct_memory'), s.end('a'), event('task_started', 'b'), s.say('b', 'Answer b'), s.end('b'));
  assert.deepEqual(await s.hook('b'), { status: 'progress' });
  assert.deepEqual(s.saved(), ['Answer b']);
  assert.equal(JSON.parse(await readFile(join(s.directory, 'format-skips.json'), 'utf8')).count, 1);
});

test('claude-code: around a turn that is left out, the output of a Cairn skill still is not saved', supported, async t => {
  const s = await session(t, 'claude-code'), result = note('n', '<task-notification>done</task-notification>') + s.say('n', 'The output of the skill.');
  const skill = line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'cairn-memory:forget' } }] } });
  await s.write(note('a', '<command-name>/cairn-memory:forget</command-name>'), s.call('a', 'forget_memory'), s.say('a', 'Forgotten.'), result, plain(s, 'b'),
    s.ask('c', 'Forget the violet office.'), skill, s.call('c', 'forget_memory'), s.say('c', 'Forgotten.'), result, plain(s, 'd'),
    note('e', '<command-name>/cairn-memory:status</command-name>'), program(plain(s, 'm')), s.say('e', 'Active.'), program(plain(s, 'n')), result, plain(s, 'f'));
  assert.deepEqual(await s.hook('f'), { status: 'progress' });
  assert.deepEqual(s.saved(), ['b', 'd', 'f'].flatMap(both));
});

test('claude-code: a very long text does not stop the saving where only its beginning is read', supported, async t => {
  const s = await session(t, 'claude-code'), command = turn => note(turn, `<command-name>/tidy</command-name>\n<command-args>${'x'.repeat(40_000)}</command-args>`);
  const reply = 'Cairn ' + 'y'.repeat(9_000), tooLong = reply.repeat(4);
  await s.write(command('a'), program(s.ask('m', 'Ask m') + s.say('m', tooLong)), s.say('a', reply), s.say('a', tooLong), command('b'), s.call('b', 'forget_memory'), s.say('b', 'Answer b'), plain(s, 'c'));
  assert.deepEqual(await s.hook('c'), { status: 'progress' });
  assert.deepEqual(s.saved(), [reply, ...both('c')]);
});

test('claude-code: a slash command and the news of a background task are turns of their own', supported, async t => {
  const s = await session(t, 'claude-code');
  const machine = (turn, text) => line({ type: 'user', uuid: id(), promptId: turn, message: { role: 'user', content: text } });
  // No event ran after the first turn.
  await s.write(plain(s, 'a'), machine('b', '<command-name>/tidy</command-name>'), s.call('b', 'inspect_memory'));
  await s.hook(null);
  assert.deepEqual(s.saved(), both('a'));
  await s.write(s.call('b', 'forget_memory'), s.say('b', 'The violet office is forgotten.'));
  await s.hook('b');
  await s.write(machine('c', '<task-notification>done</task-notification>'), s.say('c', 'The build is done.'));
  assert.deepEqual(await s.hook('c'), { status: 'progress' });
  assert.deepEqual(s.saved(), [...both('a'), 'The build is done.']);
});

test('claude-code: a turn whose ID changes at the result of a tool stays one turn', supported, async t => {
  const s = await session(t, 'claude-code');
  const [use, result] = s.call('b', 'inspect_memory').trimEnd().split('\n');
  await s.write(s.ask('a', 'Forget the violet office.'), use + '\n', result + '\n');
  await s.hook('a');
  assert.deepEqual(s.saved(), []);
  await s.write(s.call('b', 'forget_memory'), s.say('b', 'The violet office is forgotten.'));
  await s.hook('b');
  await s.write(plain(s, 'c'));
  await s.hook('c');
  assert.deepEqual(s.saved(), both('c'));
});

test('claude-code: without IDs, a turn begins with a typed prompt', supported, async t => {
  const s = await session(t, 'claude-code');
  const old = text => text.replaceAll(/"(?:promptId|stop_reason)":"[^"]*",?/gu, '');
  await s.write(old(plain(s, 'a') + forgets(s, 'b')));
  await s.hook(undefined);
  assert.deepEqual(s.saved(), both('a'));
  await s.write(old(plain(s, 'c')));
  await s.hook(undefined);
  assert.deepEqual(s.saved(), [...both('a'), ...both('c')]);
});

test('the hook reads which turn has ended', () => {
  const payload = { hook_event_name: 'Stop', session_id: sessionId, transcript_path: '/synthetic/transcript.jsonl' };
  assert.equal(hookSelection({ ...payload, turn_id: 'turn' }, 'Stop', 'codex').turn, 'turn');
  assert.equal(hookSelection({ ...payload, prompt_id: 'prompt' }, 'Stop', 'claude-code').turn, 'prompt');
  for (const extra of [{}, { turn_id: null }, { prompt_id: 7 }]) assert.equal(hookSelection({ ...payload, ...extra }, 'Stop', 'codex').turn, undefined);
});

test('the installed hook leaves out a turn that forgets, and waits for a turn that goes on', { ...supported, skip: process.platform !== 'linux' }, async t => {
  const { path } = createTestWorkspace(t, { prefix: 'core-local-forget-turn-' }), out = join(path, 'candidate'), manifest = buildCoreLocalCandidate(out);
  const f = await installerFixture(t, { db: join(path, 'legacy.sqlite') });
  await f.setEngine("console.log(JSON.stringify(args[1] === 'stop' ? { still_running: 0 } : { daemons: [] }));");
  const app = join(f.root, 'engine', manifest.engineId, 'app', 'node_modules'), packaged = join(app, manifest.package.name);
  await mkdir(app, { recursive: true, mode: 0o700 });
  execFileSync('tar', ['-xzf', join(out, manifest.archive.filename), '-C', app]);
  await rename(join(app, 'package'), packaged);
  const executable = join(packaged, 'packaging/core-local/capture-cli.mjs'), installationDirectory = join(f.root, 'capture', 'claude');
  const sourceRoot = join(f.home, 'sources'), pluginRoot = join(f.home, 'support'), usageRoot = join(f.root, 'usage'), clientConfigPath = join(f.home, 'hooks.json');
  for (const directory of [dirname(installationDirectory), sourceRoot, pluginRoot, usageRoot]) await mkdir(directory, { mode: 0o700 });
  await writeFile(clientConfigPath, '{}\n', { mode: 0o600 });
  const { ownerId } = JSON.parse(await readFile(join(f.root, 'installation.json')));
  assert.equal((await initLocalRawStore({ databasePath: f.database })).status, 'initialized');
  assert.equal((await setupLocalRaw({ version: 'local-raw-setup-request-v1', installationDirectory, databasePath: f.database,
    namespace: { ownerId, scope: 'personal', projectId: null }, client: 'claude-code', sourceRoot, clientConfigPath, usageRoot, installation: { pluginRoot },
    rawMode: 'local-plain-v1', rawCapBytes: 1_000_000, dailyCap: 20, providerApiKeyEnv: 'OPENAI_API_KEY', plaintextRawConsent: true,
    foregroundConsent: true, interpretationConsent: false })).status, 'prepared');
  assert.equal((await createLocalRawSetup({ installationDirectory }).activate()).status, 'active');
  const options = { root: f.root, manifest, env: f.env, captureClient: 'claude' };
  await runLocalCutover({ ...options, action: 'prepare' });
  const { targetPath, generation } = await runLocalCutover({ ...options, action: 'activate-capture' });
  const { runBoundCapture } = await import(pathToFileURL(join(dirname(executable), 'capture-hook.mjs')).href);
  const s = formats['claude-code'], transcript = join(sourceRoot, 'session.jsonl'), session = randomUUID();
  const hook = (name, extra) => runBoundCapture({ directory: join(installationDirectory, 'core-' + generation), event: name, executable,
    payload: { hook_event_name: name, session_id: session, transcript_path: transcript, ...extra } }, new AbortController().signal);
  const write = (...rows) => appendFile(transcript, rows.join(''), { mode: 0o600 });
  const saved = () => {
    const db = new DatabaseSync(targetPath, { readOnly: true });
    try { return db.prepare('SELECT content FROM cairn_raw_messages').all().map(row => JSON.parse(row.content)).sort(); } finally { db.close(); }
  };

  assert.deepEqual(await hook('SessionStart', { source: 'startup' }), { status: 'ready' });
  await write(plain(s, 'a'), s.ask('b', 'Forget the violet office.'));
  assert.deepEqual(await hook('Stop', { prompt_id: 'a' }), { status: 'progress' });
  assert.deepEqual(saved(), both('a').sort());
  await write(s.say('b', 'Looking for the violet office.', true), s.call('b', 'inspect_memory'));
  assert.deepEqual(await hook('PreCompact'), { status: 'ready' });
  await write(s.call('b', 'forget_memory'), s.say('b', 'The violet office is forgotten.'));
  assert.deepEqual(await hook('Stop', { prompt_id: 'b' }), { status: 'ready' });
  // Older versions do not write why the answer ended. The event says which turn it was.
  await write(plain(s, 'c').replaceAll('"end_turn"', 'null'));
  assert.deepEqual(await hook('Stop', { prompt_id: 'c' }), { status: 'progress' });
  assert.deepEqual(saved(), [...both('a'), ...both('c')].sort());
});
