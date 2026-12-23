import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, readFile, writeFile, rename } from 'node:fs/promises';
import { fixture, header, item, jsonl, stableCapture } from './helpers.mjs';
import { virtualHook } from './lock-contention.mjs';
import { workerFromHandoff } from '../hook.mjs';
import { prepareCapture, runWorker, resetCapture, establishPauseBoundary, stopCapture, withHookScan } from '../worker.mjs';
import { cursorPath, publishCursor } from '../cursor.mjs';
import { transcriptDigest } from '../digest.mjs';
import { MAX_LINE, MAX_READ, PARSER_REVISION } from '../parser.mjs';
import { clientProjectId } from '../../client/pairing.mjs';
import { setPaused } from '../../client/control-state.mjs';
import { withSourceReadObserver } from '../source.mjs';

const omitted = item('TEXT_CANARY', 1, 'user', { future: 'KEY_CANARY' });
const rest = item('REPLY_CANARY', 2, 'assistant') + item('Readable', 3) + item('Answer', 4, 'assistant');
const sent = f => f.calls.flatMap(body => body.messages.map(m => m.content));
const run = f => runWorker(f.binding, { guard: f.guard, transport: f.transport });
for (const prefix of [false, true]) test('unread at the end of a cloud window, preceding message ' + prefix, async t => {
  const f = await fixture(t, { observed: false }), cwd = '/synthetic/project';
  const clientOptions = { home: f.home, root: f.root, usesClaude: false, env: {} };
  await f.observe(await clientProjectId({ ...clientOptions, client: 'codex' }, cwd));
  let handoff;
  const options = { clientOptions, targetId: f.binding.targetId, launch: text => { handoff = JSON.parse(text); } };
  // One read begins at the position. The unread record is its last one, to the byte.
  const earlier = prefix ? item('Earlier') : '', end = (await f.cursor()).offset + MAX_READ - MAX_LINE - 1024;
  const length = end - omitted.length - earlier.length - header().length;
  const pad = jsonl({ type: 'other' }).padStart(200000);
  await appendFile(f.path, earlier + pad.repeat(3) + jsonl({ type: 'other' }).padStart(length - 600000) + omitted + rest);
  const result = await virtualHook(t, { hook_event_name: 'Stop', session_id: f.binding.sessionId,
    transcript_path: f.path, cwd }, options);
  assert.equal(result.status, 'launched');
  const position = await f.cursor();
  if (prefix) assert.equal(position.pending.end, end - omitted.length);
  else {
    assert.deepEqual([position.pending, position.offset], [null, end]);
    assert.equal(position.suppressReplies, true);
  }
  await workerFromHandoff(handoff, { ...options, transport: f.transport, guard: f.guard });
  assert.deepEqual(sent(f), [...(prefix ? ['Earlier'] : []), 'Readable', 'Answer']);
  assert.doesNotMatch(JSON.stringify([f.calls, await f.cursor(), handoff]), /CANARY|unread/);
});

for (const boundary of ['pause','reset','source','project','image','rich']) test('reply suppression across ' + boundary, async t => {
  const f = await fixture(t, { text: header() + omitted });
  await run(f);
  assert.equal((await f.cursor()).suppressReplies, true);
  if (boundary === 'pause') { await setPaused(f.root, true); await setPaused(f.root, false); }
  if (boundary === 'reset') await resetCapture(f.binding, { hostsStopped: true, confirm: true });
  if (boundary === 'project') f.binding.projectId = 'c'.repeat(64);
  if (boundary === 'source') {
    await rename(f.path, f.path + '.old');
    await writeFile(f.path, header());
  }
  await run(f);
  const readable = ['image','rich'].includes(boundary);
  if (readable) await appendFile(f.path, item('', 2, 'user', {
    content: boundary === 'image' ? [{ type: 'image' }] : [{ type: 'text', text: 'file', text_elements: [{}] }] }));
  if (readable) {
    await run(f);
    assert.ok(!Object.hasOwn(await f.cursor(), 'suppressReplies'));
  }
  await appendFile(f.path, rest);
  await run(f);
  assert.equal((await f.cursor()).accepted, rest.length - (readable ? 0 : item('REPLY_CANARY', 2, 'assistant').length));
  assert.deepEqual(sent(f), [...(readable ? ['REPLY_CANARY'] : []), 'Readable', 'Answer']);
  assert.ok(!Object.hasOwn(await f.cursor(), 'suppressReplies'));
});

for (const boundary of ['none','pause','project','reset']) test('revision retry with ' + boundary, async t => {
  const f = await fixture(t, { text: header() + item('Earlier') });
  await run(f);
  const offset = (await f.cursor()).offset;
  await appendFile(f.path, jsonl({ type: 'private' }) + item('Gap'));
  assert.equal((await run(f)).status, 'unsupported_format');
  const prior = await f.cursor();
  assert.equal(prior.parserRevision, PARSER_REVISION);
  assert.equal(prior.offset, offset);
  let reads = 0;
  await withSourceReadObserver(() => reads++, async () => {
    for (const check of [prepareCapture, establishPauseBoundary]) assert.equal((await check(f.binding)).status, 'unsupported_format');
    await run(f);
  });
  assert.equal(reads, 0);
  await publishCursor(cursorPath(f.root, f.binding.targetId, f.binding.sessionId),
    { ...prior, parserRevision: 'a'.repeat(64) }, prior);
  await writeFile(f.path, header() + item('Earlier') + jsonl({ type: 'neutral' }) + item('Gap'));
  if (boundary === 'pause') { await setPaused(f.root, true); await setPaused(f.root, false); }
  if (boundary === 'project') f.binding.projectId = 'd'.repeat(64);
  if (boundary === 'reset') await resetCapture(f.binding, { confirm: true, hostsStopped: true });
  if (boundary !== 'project') await establishPauseBoundary(f.binding);
  const resumed = await run(f);
  if (boundary === 'project') {
    assert.equal(resumed.status, 'binding_changed');
    assert.equal(resumed.state.skipped.binding_changed, resumed.state.offset);
  }
  await appendFile(f.path, item('Later'));
  await run(f);
  await run(f);
  assert.deepEqual(sent(f), ['Earlier', ...(boundary === 'none' ? ['Gap'] : []), 'Later']);
});

test('a reset starts again after a stop, but not in a conversation that Codex asked not to keep', async t => {
  const f = await fixture(t, { text: header() + jsonl({ type: 'private' }) });
  const reset = () => resetCapture(f.binding, { hostsStopped: true, confirm: true });
  assert.equal((await run(f)).status, 'unsupported_format');
  assert.equal((await reset()).status, 'state_reset');
  await appendFile(f.path, item('Kept'));
  await run(f);
  await stopCapture(f.binding, true);
  await appendFile(f.path, item('MARKED_CANARY'));
  assert.equal((await reset()).status, 'unsupported_format');
  assert.equal((await run(f)).status, 'unsupported_format');
  assert.deepEqual(sent(f), ['Kept']);
});

// Earlier versions stopped for good without saying why. A mark from Codex says why.
test('a mark that comes after an older stop still keeps a reset from starting again', async t => {
  const f = await fixture(t, { text: header() + jsonl({ type: 'private' }) });
  await run(f);
  const { parserRevision, ...older } = await f.cursor();
  await publishCursor(cursorPath(f.root, f.binding.targetId, f.binding.sessionId), older, await f.cursor());
  await stopCapture(f.binding, true);
  assert.equal((await resetCapture(f.binding, { hostsStopped: true, confirm: true })).status, 'unsupported_format');
  await appendFile(f.path, item('MARKED_CANARY'));
  await run(f);
  assert.deepEqual(sent(f), []);
});

test('a header that this version cannot read stops until an update, and one of an older Codex only leaves the chat out', async t => {
  for (const [history_mode, stops] of [['future', true], [7, true], [undefined, false], ['legacy', false]]) {
    const f = await fixture(t, { text: header({ history_mode }) + item('First') });
    assert.equal((await run(f)).status, 'unsupported_format');
    const cursor = await f.cursor();
    assert.equal(cursor.parserRevision, stops ? PARSER_REVISION : undefined, String(history_mode));
    assert.equal(cursor.offset, 0);
    assert.deepEqual(f.calls, []);
  }
});

test('local revision changes only the source marker', async t => {
  const { keyed, markClearOnceBlock, readSession, initializeSession, validateCursor, refuseCapture } =
    await import('../../../packaging/core-local/capture-state.mjs');
  const { join } = await import('node:path');
  const { readFile } = await import('node:fs/promises');
  const f = await fixture(t);
  const identity = { directory: f.root, sessionKey: 'test', key: Buffer.alloc(32), client: 'codex',
    wireSessionId: 'wire', authorityCommitment: 'c'.repeat(64), keyCommitment: 'a'.repeat(64),
    cursorPath: join(f.root, 'test.json'), claimPath: join(f.root, 'test.claim.json') };
  const cursor = { version: 'local-raw-cursor-v1', sessionKey: identity.sessionKey, wireSessionId: identity.wireSessionId,
    authorityCommitment: identity.authorityCommitment, epoch: 0, offset: 10, issuedOrdinal: 0,
    source: { identity: 'b'.repeat(64), anchor: { start: 0, end: 10, commitment: 'd'.repeat(64) } },
    selection: {}, pending: null, blockedReason: 'source_unavailable', suppressReplies: true };
  const position = [cursor.source.identity, cursor.source.anchor.commitment, cursor.offset, 0];
  for (const reason of ['source_unavailable','record_limit']) {
    const label = reason.replace('_', '-') + '-block';
    const marker = join(f.root, 'test.' + label);
    await markClearOnceBlock(identity, cursor, reason);
    const expected = reason === 'record_limit' ? position : [...position, PARSER_REVISION];
    assert.equal(await readFile(marker, 'utf8'), keyed(identity.key, label, expected).digest('hex'));
  }
  await initializeSession(identity, cursor);
  assert.deepEqual(await readSession(identity, 'codex'), cursor);
  await writeFile(join(f.root, 'test.source-unavailable-block'), keyed(identity.key, 'source-unavailable-block', position).digest('hex'));
  assert.deepEqual(await readSession(identity, 'codex'), { ...cursor, blockedReason: null });
  assert.throws(() => validateCursor({ ...cursor, suppressReplies: false }, identity, 'codex'));
  await refuseCapture(identity, cursor);
  assert.equal((await readSession(identity, 'codex')).blockedReason, 'capture_refused');
});

test('a stop ends the launched loop and a pending range excludes unread records', async t => {
  const f = await fixture(t, { text: header() + item('Before') + omitted + rest + jsonl({ type: 'private' }) });
  const prepared = await prepareCapture(f.binding);
  assert.equal(prepared.state.pending.end, header().length + item('Before').length);
  const result = await runWorker(f.binding, { guard: f.guard, transport: f.transport, byteEnd: prepared.state.pending.end });
  assert.equal(result.status, 'unsupported_format');
  assert.equal(result.state.parserRevision, PARSER_REVISION);
  assert.deepEqual(sent(f), ['Before']);
  assert.equal(result.state.suppressReplies, true);
  assert.equal(result.state.offset, header().length + item('Before').length + omitted.length + item('REPLY_CANARY', 2, 'assistant').length);
});

// The version before began to send this range. Between its four messages stand records that are left
// out now, or that hold the replies after them back.
test('a range that an earlier version began to send is sent again as it was', async t => {
  const { transcript, cursor, sent: before } = JSON.parse(await readFile(new URL('./fixtures/pending-range.json', import.meta.url), 'utf8'));
  const f = await fixture(t, { text: transcript }), { state } = await prepareCapture(f.binding);
  assert.ok(state.pending.end < cursor.pending.end);
  // These belong to this file and this folder.
  const { file, binding, generation, arm } = state, digest = (await transcriptDigest(f.binding))(await readFile(f.path));
  await publishCursor(cursorPath(f.root, f.binding.targetId, f.binding.sessionId),
    { ...cursor, file, binding, generation, arm, pending: { ...cursor.pending, digest } }, state);
  await run(f);
  assert.deepEqual(f.calls.map(stableCapture), before);
  assert.deepEqual([(await f.cursor()).offset, (await f.cursor()).pending], [cursor.pending.end, null]);
});

for (const type of ['item_moderated', 'item_retracted', 'item_withheld', 'item_suppressed', 'item_censored', 'turn_moderation_metadata'])
  test('a reply that Codex takes back in a record of its own is not sent: ' + type, async t => {
    const mark = jsonl({ type: 'event_msg', payload: { type, thread_id: 'synthetic', item_id: 'item-2' } });
    const f = await fixture(t, { text: header() + item('Question', 1) + item('Reply', 2, 'assistant') + mark });
    const { status } = await run(f);
    // The last one has long been known and takes nothing back.
    if (type === 'turn_moderation_metadata') assert.deepEqual(sent(f), ['Question', 'Reply']);
    else assert.deepEqual([status, sent(f)], ['unsupported_format', []]);
  });

// A later version may know this envelope. What waits to be sent has to read the same then.
test('a reply in a new envelope is left out of a pending range, and the replies after it are kept', async t => {
  const reply = JSON.parse(item('REPLY_CANARY', 2, 'assistant'));
  reply.payload.type = 'item_finished';
  const envelope = jsonl(reply), before = header() + item('Before');
  const f = await fixture(t, { text: before + envelope + item('Answer', 3, 'assistant') });
  assert.equal((await prepareCapture(f.binding)).state.pending.end, before.length);
  await run(f);
  await run(f);
  assert.deepEqual(sent(f), ['Before', 'Answer']);
  const { offset } = await f.cursor(), summary = {}, later = item('Later', 4, 'assistant');
  await appendFile(f.path, envelope + later);
  const { pending } = (await withHookScan(summary, () => prepareCapture(f.binding))).state;
  assert.deepEqual([pending.start, pending.end], [offset + envelope.length, offset + envelope.length + later.length]);
  assert.deepEqual(summary, { unread: true });
  await run(f);
  assert.deepEqual(sent(f), ['Before', 'Answer', 'Later']);
});

test('local grouped positions suppress replies until readable user input', async t => {
  const { advanceCapture } = await import('../../../packaging/core-local/capture-progress.mjs');
  const { cursorSource, openWorkerSource, sourceBudget } = await import('../../../packaging/core-local/capture-source.mjs');
  const { initializeSession, readSession } = await import('../../../packaging/core-local/capture-state.mjs');
  const { FORMAT } = await import('../parser.mjs');
  const { join } = await import('node:path');
  const f = await fixture(t, { observed: false });
  const identity = { directory: f.root, sessionKey: 'test', key: Buffer.alloc(32), client: 'codex',
    wireSessionId: 'wire', authorityCommitment: 'c'.repeat(64), keyCommitment: 'a'.repeat(64),
    cursorPath: join(f.root, 'test.json'), claimPath: join(f.root, 'test.claim.json') };
  const options = { authority: { client: 'codex', namespace: {}, expectedNamespaceGeneration: 'initial' } };
  const operation = { check() {}, remaining: () => 150000, signal: new AbortController().signal };
  const context = { sourcePath: f.path, sessionId: f.binding.sessionId,
    formatAuthority: { format: FORMAT, sessionId: f.binding.sessionId, creatorVersion: '0.157.1', qualifiedCreatorVersion: null } };
  const saved = [];
  async function capture() {
    const bytes = sourceBudget(operation), opened = await openWorkerSource(context, operation, bytes);
    try {
      const cursor = await readSession(identity, 'codex');
      if (!cursor) {
        const offset = header().length;
        await initializeSession(identity, { version: 'local-raw-cursor-v1', sessionKey: identity.sessionKey,
          wireSessionId: identity.wireSessionId, authorityCommitment: identity.authorityCommitment, epoch: 0,
          offset, issuedOrdinal: 0, source: await cursorSource(identity, opened, offset), selection: {},
          pending: null, blockedReason: null });
        return;
      }
      const result = await advanceCapture({ options, identity, context, opened, cursor, operation, bytes,
        dispatch: async (selection, message) => { saved.push(message.content); return { status: 'done' }; } });
      assert.equal(result.status, 'progress');
    } finally { await opened.close(); }
  }
  await capture();
  await appendFile(f.path, omitted + item('REPLY_CANARY', 10, 'assistant'));
  await capture();
  assert.equal((await readSession(identity, 'codex')).suppressReplies, true);
  await appendFile(f.path, rest + omitted + item('Image', 7, 'user', { content: [{ type: 'image' }] }) +
    item('After image', 8, 'assistant'));
  await capture();
  assert.deepEqual(saved, ['Readable','Answer','After image']);
  const cursor = await readSession(identity, 'codex');
  assert.ok(!Object.hasOwn(cursor, 'suppressReplies'));
  assert.deepEqual(cursor.selection, {});
});
