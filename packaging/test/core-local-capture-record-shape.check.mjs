import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { privateDirectory } from '../../integrations/client/private-state.mjs';
import { prepareRawRecord } from '../../integrations/client/raw/message.mjs';
import { FORMAT } from '../../integrations/codex/parser.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { dispatchCapture } from '../core-local/capture-dispatch.mjs';
import { advanceCapture } from '../core-local/capture-progress.mjs';
import { cursorSource, openWorkerSource, prepareCaptureRecord, producerInput, sourceBudget, verifyCursorSource } from '../core-local/capture-source.mjs';
import { bindRoot, initializeSession, loadIdentity, readSession } from '../core-local/capture-state.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const sessionId = 'synthetic-session', scope = { owner: 'synthetic-owner', namespace: 'project\0synthetic-project' };
const line = row => JSON.stringify(row) + '\n';
const item = value => line({ type: 'event_msg', payload: { type: 'item_completed', thread_id: sessionId, turn_id: 't', item: { id: randomUUID(), ...value } } });
const say = {
  'claude-code': (role, text, more) => line({ type: role, uuid: randomUUID(), ...more, message: { role, content: [{ type: 'text', text }] } }),
  codex: (role, text, more) => item(role === 'user' ? { type: 'UserMessage', content: [{ type: 'text', text }], ...more }
    : { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text }], ...more }),
};
// What the clients write of what their tools did. It grows with the conversation, and nothing in it is a message.
const list = (count, entry) => Array.from({ length: count }, (_, index) => entry(index));
const nested = levels => levels ? { child: nested(levels - 1) } : {};
const shapes = {
  'a tally of 6,000 tool calls': { records: list(6_000, index => ({ event_id: `event-${index}`, source: 'tool', tool_name: 'Read' })) },
  '30,000 numbers': { values: list(30_000, index => index) },
  '3,000 file names as keys': { files: Object.fromEntries(list(3_000, index => [`src/a-longer-folder-name/file-${index}.mjs`, 1])) },
  '100 levels': nested(100),
};
const written = {
  'claude-code': shape => line({ type: 'user', uuid: randomUUID(), toolUseResult: shape, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u', content: 'ok' }] } }),
  codex: shape => line({ type: 'compacted', payload: { message: '', replacement_history: shape } }),
};

async function session(t, client) {
  const { path } = createTestWorkspace(t, { prefix: 'core-local-record-shape-' });
  const installation = join(path, 'capture', client);
  const header = client === 'codex' ? line({ type: 'session_meta', payload: { id: sessionId, source: 'cli', cli_version: '0.157.1', history_mode: 'paginated' } }) : '';
  const options = { stateRoot: join(installation, 'state'), identityKeyPath: join(installation, 'identity.key'), authority: { client,
    namespace: { projectId: 'synthetic-project' }, storeId: 'synthetic-store', targetId: 'synthetic-target', expectedNamespaceGeneration: 'initial' } };
  const context = { sessionId, sourcePath: join(path, 'transcript.jsonl'), pluginRoot: path,
    formatAuthority: client === 'codex' ? { format: FORMAT, sessionId, creatorVersion: '0.157.1', qualifiedCreatorVersion: null } : null };
  const operation = { signal: new AbortController().signal, check() {}, remaining: () => 155_000 };
  const saved = [], service = {
    enqueueCapture(_scope, { messages: [message] }) { saved.push(message.content); return { status: 'accepted' }; },
    captureStatus: () => ({ status: 'done' }), runCapture: () => ({ status: 'done', result: {} }),
  };
  await mkdir(dirname(options.stateRoot), { recursive: true, mode: 0o700 });
  await privateDirectory(options.stateRoot);
  await writeFile(options.identityKeyPath, '1'.repeat(64), { mode: 0o600 });
  await writeFile(context.sourcePath, header, { mode: 0o600 });
  const identity = await loadIdentity(options, context, operation), offset = Buffer.byteLength(header);
  await bindRoot(options, identity, true, operation);
  const opened = await openWorkerSource(context, operation, sourceBudget(operation));
  await initializeSession(identity, { version: 'local-raw-cursor-v1', sessionKey: identity.sessionKey, wireSessionId: identity.wireSessionId,
    authorityCommitment: identity.authorityCommitment, epoch: 0, offset, issuedOrdinal: 0, source: await cursorSource(identity, opened, offset),
    selection: client === 'codex' ? {} : { ownSkillTurn: false, awaitingUserBoundary: false }, pending: null, blockedReason: null });
  await opened.close();
  const skips = join(identity.directory, identity.sessionKey + '.record-limit.json');
  return { saved, write: (...rows) => appendFile(context.sourcePath, rows.join('')),
    skipped: async () => JSON.parse(await readFile(skips, 'utf8').catch(() => '{}')).skippedOverLimitRecords ?? 0,
    async hook() {
      const bytes = sourceBudget(operation), cursor = await readSession(identity, client), source = await openWorkerSource(context, operation, bytes);
      try {
        await verifyCursorSource(identity, source, cursor);
        return await advanceCapture({ options, identity, context, opened: source, cursor, operation, bytes,
          dispatch: (selection, message, recovering) => dispatchCapture(service, scope, selection, message, operation.signal, recovering) });
      } finally { await source.close(); }
    },
    // Reads the only record of the file with `reader`, and says whether a message came out.
    async read(reader, limits) {
      const source = await openWorkerSource(context, operation, sourceBudget(operation)), size = (await source.file.stat()).size;
      try {
        const result = await reader(producerInput(options, identity, context, source.source, { start: offset, end: size }, 1,
          client === 'codex' ? {} : { ownSkillTurn: false, awaitingUserBoundary: false }), { identityKey: identity.key, limits });
        await result.message?.close();
        return result.disposition;
      } finally { await source.close(); }
    },
    only: record => writeFile(context.sourcePath, header + record, { mode: 0o600 }) };
}

for (const client of Object.keys(say)) {
  for (const [name, shape] of Object.entries(shapes)) test(`${client}: a record with ${name} does not stop the saving`, supported, async t => {
    const s = await session(t, client);
    await s.write(say[client]('user', 'Before'), written[client](shape), say[client]('assistant', 'After'));
    assert.deepEqual(await s.hook(), { status: 'progress' });
    assert.deepEqual(s.saved, ['Before', 'After']);
    // `status` counts what was too long to save. A record that could be read is no message, so it is not counted.
    assert.equal(await s.skipped(), name === '100 levels' ? 1 : 0);
  });
  test(`${client}: a conversation that had stopped in front of such a record goes on from there`, supported, async t => {
    const s = await session(t, client), [tally] = Object.values(shapes);
    await s.write(say[client]('user', 'Before'));
    // Earlier versions left the cursor here, and every later event stopped at the next record.
    assert.deepEqual(await s.hook(), { status: 'progress' });
    await s.write(written[client](tally), say[client]('assistant', 'After'), written[client](tally), say[client]('user', 'Next'));
    assert.deepEqual(await s.hook(), { status: 'progress' });
    assert.deepEqual(s.saved, ['Before', 'After', 'Next']);
    assert.deepEqual(await s.hook(), { status: 'ready' });
  });
  test(`${client}: a record waits for the next try when the time runs out, wherever that happens`, supported, async t => {
    const s = await session(t, client), clock = performance.now.bind(performance);
    let calls = 0, last = Infinity;
    t.mock.method(performance, 'now', () => ++calls > last ? 1e12 : clock());
    await s.only(written[client]({ values: list(3_000, index => index) }));
    assert.equal(await s.read(prepareCaptureRecord), 'excluded');
    const all = calls;
    assert.ok(all > 5);
    for (last = 1; last < all; last++) {
      calls = 0;
      await assert.rejects(s.read(prepareCaptureRecord), { code: 'raw_source_resource_limit' }, `after ${last} looks at the clock`);
    }
  });
  test(`${client}: a message is passed over exactly where the reader of messages would refuse it`, supported, async t => {
    const s = await session(t, client), text = length => 'x'.repeat(length);
    const padded = length => s.only(say[client]('user', 'Message', client === 'codex' ? { id: text(length) } : { [text(length)]: 1 }));
    const refused = async length => {
      await padded(length);
      return s.read(prepareRawRecord).then(() => false, error => { if (error.code !== 'raw_source_resource_limit') throw error; return true; });
    };
    let fits = 1, over = 65_536;
    while (over - fits > 1) {
      const middle = Math.floor((fits + over) / 2);
      if (await refused(middle)) over = middle; else fits = middle;
    }
    for (const [length, expected] of [[fits, 'selected'], [over, 'over_limit']]) {
      await padded(length);
      assert.equal(await s.read(prepareCaptureRecord), expected);
    }
  });
}
test('codex: a message that an earlier version began to send is measured as that version did', supported, async t => {
  const s = await session(t, 'codex'), padded = length => s.only(say.codex('user', 'Message', { id: 'x'.repeat(length) }));
  // The version of Codex that the engine names in the source of a message can be longer today.
  const read = restored => s.read((input, options) => {
    input.formatAuthority = { ...input.formatAuthority, qualifiedCreatorVersion: '0.157.1' };
    return prepareCaptureRecord(input, options, false, restored && (async snapshot => {
      snapshot.formatAuthority.qualifiedCreatorVersion = null;
      input.formatAuthority = snapshot.formatAuthority;
    }));
  });
  let fits = 1, over = 65_536;
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    await padded(middle);
    if (await s.read(prepareCaptureRecord) === 'selected') fits = middle; else over = middle;
  }
  await padded(fits);
  assert.deepEqual([await read(false), await read(true)], ['over_limit', 'selected']);
});
test('claude-code: a message with 6,000 more parts in its record is passed over and counted', supported, async t => {
  const s = await session(t, 'claude-code');
  await s.write(say['claude-code']('user', 'Before'), say['claude-code']('user', 'Too much', { extra: shapes['a tally of 6,000 tool calls'] }),
    say['claude-code']('assistant', 'After'));
  assert.deepEqual(await s.hook(), { status: 'progress' });
  assert.deepEqual(s.saved, ['Before', 'After']);
  assert.equal(await s.skipped(), 1);
});
test('claude-code: in the turn of a Cairn skill, such a record does not let its reply through', supported, async t => {
  const s = await session(t, 'claude-code'), command = text => line({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: text } });
  await s.write(command('<command-name>/cairn-memory:status</command-name>'), written['claude-code'](shapes['100 levels']), written['claude-code'](shapes['30,000 numbers']),
    say['claude-code']('assistant', 'Active.'), say['claude-code']('user', 'Next', { promptSource: 'typed' }), say['claude-code']('assistant', 'Answer'));
  assert.deepEqual(await s.hook(), { status: 'progress' });
  assert.deepEqual(s.saved, ['Next', 'Answer']);
});
test('claude-code: a very long text does not stop the saving where only its beginning is read', supported, async t => {
  const s = await session(t, 'claude-code'), command = name => line({ type: 'user', uuid: randomUUID(),
    message: { role: 'user', content: `<command-name>/${name}</command-name>\n<command-args>${'x'.repeat(40_000)}</command-args>` } });
  const reply = 'Cairn ' + 'y'.repeat(9_000);
  await s.write(command('tidy'), say['claude-code']('assistant', reply), say['claude-code']('assistant', reply.repeat(4)), say['claude-code']('assistant', 'Done'),
    command('cairn-memory:status'), say['claude-code']('assistant', 'Active.'));
  assert.deepEqual(await s.hook(), { status: 'progress' });
  assert.deepEqual(s.saved, [reply, 'Done']);
});
