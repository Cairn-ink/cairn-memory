import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createMemoryService } from '../../packages/core/src/service/index.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { dispatchCapture } from '../core-local/capture-dispatch.mjs';
import { serveStdio } from '../core-local/host.mjs';
import { localClock } from '../core-local/local-provider.mjs';

const scope = { owner: 'reader', namespace: 'personal\0' };
const query = 'Where does the orienteering club meet?', minute = 60_000;
const plain = { query, types: ['memory', 'card'], intent: 'current' };
// The second read that the instructions describe.
const again = { query, types: ['memory'], intent: 'current', representation: 'representation-v2-dated' };

async function serve(runtime, name, args, options = {}) {
  const frame = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  let output = '';
  await serveStdio(Readable.from([JSON.stringify(frame) + '\n']), { write(line) { output += line; } },
    { owner: scope.owner, database: '/synthetic/shared.sqlite', ...options }, { shared: { runtime, async authorize() {} } });
  const { result } = JSON.parse(output);
  return { ...JSON.parse(result.content[0].text), text: result.content[0].text, meta: result._meta };
}

async function store(t) {
  const workspace = createTestWorkspace(t, { prefix: 'core-local-empty-read-' });
  const runtime = await openStorage(join(workspace.path, 'local.sqlite'), undefined, { contextReadLinkedCards: 'session' });
  t.after(() => runtime.close());
  const writer = createMemoryService({ storage: runtime.storage, clock: localClock, model: null, embedder: null,
    tokens: { countTokens: () => 1 }, gate: { assertOpen() {} }, config: { rawCapture: { enabled: true } } });
  return {
    runtime, call: (name, args) => serve(runtime, name, args),
    async say(id, content, occurredAtMs = Date.now() - 300 * minute, role = 'user') {
      const { status } = await dispatchCapture(writer, scope, { client: 'fixture', sessionId: id, eventId: id },
        { id, content, role, occurredAtMs }, new AbortController().signal, false);
      assert.equal(status, 'done');
    },
  };
}

test('a first read without a memory or card gives what the second read finds', async t => {
  const { call, say } = await store(t);
  await say('club', 'The orienteering club meets at the old mill.');
  await say('reply', 'You could move the orienteering club to the library.', undefined, 'assistant');
  await say('other', 'The kettle is broken.');
  const wanted = await call('read_memory_context', again);
  assert.deepEqual(wanted.value.items.map(({ layer, role }) => [layer, role]).sort(), [['Raw', 'assistant'], ['Raw', 'user']]);
  for (const types of [plain.types, ['memory']]) {
    const read = await call('read_memory_context', { ...plain, types });
    assert.deepEqual(read.value, wanted.value);
    assert.ok(!read.text.includes('kettle'));
  }
});

test('a first read with an answer stays as it is', async t => {
  const { call, say } = await store(t);
  await call('remember_memory', { content: 'The orienteering club meets on Friday.' });
  const before = await call('read_memory_context', plain);
  await say('club', 'The orienteering club meets at the old mill.');
  assert.deepEqual((await call('read_memory_context', plain)).value, before.value);
  assert.deepEqual(before.value.items.map(item => item.body), ['The orienteering club meets on Friday.']);
});

test('a memory that was found but does not fit is named as before', async t => {
  const { call, say } = await store(t);
  await call('remember_memory', { content: 'The orienteering club meets ' + 'on every second Friday of the month '.repeat(12) });
  const small = { ...plain, maxTokens: 64 }, before = await call('read_memory_context', small);
  assert.deepEqual([before.value.items, before.value.omissions], [[], 'Some items were omitted.']);
  await say('club', 'The orienteering club meets at the old mill.');
  assert.equal((await call('read_memory_context', small)).text, before.text);
});

test('deleting a conversation is not forgetting', async t => {
  const { call, say, runtime: { storage } } = await store(t);
  await say('club', 'The orienteering club meets at the old mill.');
  await say('other', 'The orienteering club has a kettle.');
  await storage.uow.run(scope.owner, { pauseLock: true }, tx =>
    storage.raw.deleteConversation(tx, scope, { client: 'fixture', sessionId: 'other' }));
  const wanted = await call('read_memory_context', again);
  assert.equal(wanted.value.items.length, 1);
  assert.deepEqual((await call('read_memory_context', plain)).value, wanted.value);
});

test('without anything to find the reply is the plain empty one', async t => {
  const { call, say } = await store(t);
  const empty = await call('read_memory_context', plain);
  assert.deepEqual(empty.value.items, []);
  await say('other', 'The kettle is broken.');
  assert.equal((await call('read_memory_context', plain)).text, empty.text);
});

for (const [name, change] of [
  ['forget', async (call, { id, revision }) => call('forget_memory', { memoryId: id, expectedRevision: revision })],
  ['correction', async (call, { id, revision }) => call('correct_memory', { memoryId: id, content: 'The bicycle is green.', expectedRevision: revision })],
]) test(`after a ${name} the reply stays empty, and the second read is left to the assistant`, async t => {
  const { call, say } = await store(t);
  const empty = await call('read_memory_context', plain);
  await say('club', 'The orienteering club meets at the old mill.');
  const { value: { memory } } = await call('remember_memory', { content: 'The bicycle is blue.' });
  const wanted = await call('read_memory_context', again);
  assert.equal(wanted.value.items.length, 1);
  assert.deepEqual((await call('read_memory_context', plain)).value, wanted.value);
  assert.equal((await change(call, memory)).ok, true);
  assert.equal((await call('read_memory_context', plain)).text, empty.text);
  assert.deepEqual((await call('read_memory_context', again)).value.items, wanted.value.items);
});

test('both reads share one time limit, and the second one never makes the answer worse', async () => {
  const result = (...items) => ({ assembly: { framing: 'f', items }, diagnostics: { items: [] }, snapshot: null });
  const found = async () => result({ body: 'found' });
  const fail = async () => { throw Object.assign(new Error('late'), { code: 'index_unavailable' }); };
  async function read(args, took, second = found, mayAnswer = async () => true) {
    const calls = [];
    let clock = 5;
    const service = { async readContext(_set, input, options) {
      calls.push([input, options]);
      if (calls.length > 1) return second();
      clock += took;
      return result();
    } };
    const reply = await serve({ service, conversations: { now: () => clock, mayAnswer } }, 'read_memory_context', { ...plain, ...args });
    return { calls, items: reply.value.items };
  }
  let { calls, items } = await read({}, 700);
  assert.deepEqual(items, [{ body: 'found' }]);
  assert.equal(calls[0][0].deadlineMs, 3000);
  assert.deepEqual(calls[1], [{ ...again, semantic: false, deadlineMs: 3000, budget: {} }, { deadlineAtMs: 3005 }]);
  ({ calls } = await read({ maxTokens: 900, maxItems: 5, deadlineMs: 1000 }, 100.5));
  assert.deepEqual([calls[1][0].budget, calls[1][1]], [{ maxTokens: 900, maxItems: 5 }, { deadlineAtMs: 1005 }]);
  for (const [args, reads] of [[[{}, 10, fail], 2], [[{}, 10, found, async () => false], 1], [[{}, 10, found, fail], 1],
    [[{ intent: 'history' }, 10], 1], [[{ representation: 'representation-v2' }, 10], 1]]) {
    ({ calls, items } = await read(...args));
    assert.deepEqual([items, calls.length], [[], reads], JSON.stringify(args));
  }
});
