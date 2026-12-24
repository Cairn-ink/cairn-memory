// A turn in which Codex forgets or corrects something in Cairn names the very thing that has to
// go. Nothing of it is sent: not the question, not what was typed in between, not the answer.
// The rows are those of Codex 0.167 to 0.180. A script calls a tool as `tools.<name>(…)`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { MAX_READ } from '../parser.mjs';
import { item, jsonl, session } from './helpers.mjs';
import { unchecked } from './unchecked-host.mjs';

const message = (turn, text, role = 'user', extras) => item(text, text, role, extras).replace('synthetic-turn', turn);
const answer = turn => message(turn, turn + ' answer', 'assistant');
const plain = turn => message(turn, turn) + answer(turn);
const said = (...turns) => turns.flatMap(turn => [turn, turn + ' answer']);
// What Codex writes when a tool has answered, and what the model asked for.
const call = (tool, { status = 'completed', thread_id = session, result = 'done' } = {}) => jsonl({ type: 'event_msg', payload: {
  type: 'item_completed', thread_id, turn_id: 'middle', item: { type: 'McpToolCall', id: 'call', server: 'synthetic', tool, arguments: {}, status,
    result: { content: [{ type: 'text', text: result }] } } } });
const response = payload => jsonl({ type: 'response_item', payload: { ...payload,
  internal_chat_message_metadata_passthrough: { turn_id: 'middle' } } });
const script = input => response({ type: 'custom_tool_call', name: 'exec', input });
const output = text => response({ type: 'function_call_output', output: text });
// Rows of other tools, `length` bytes in all.
const work = length => {
  let text = '';
  while (length - text.length > 100000) text += output('x'.repeat(60000));
  return text + output('x'.repeat(length - text.length - output('').length));
};
const ask = message('middle', 'forget the kettle');
const list = f => readFile(f.cp.replace(/\.json$/, '.left-out'), 'utf8');

async function begin(t) {
  const f = await unchecked(t);
  await f.hook('UserPromptSubmit');
  return f;
}
async function save(f, rows, event = 'Stop') {
  await f.append(rows);
  await (await f.stop(event))?.();
  assert.equal((await f.cursor()).offset, (await stat(f.transcript)).size);
}

for (const tool of ['forget_memory', 'correct_memory', 'forget_in_cairn']) for (const status of ['completed', 'failed']) {
  test(`nothing of a turn that calls ${tool} is sent (${status})`, async t => {
    const f = await begin(t);
    await save(f, plain('first') + ask + message('middle', 'checking', 'assistant', { phase: 'commentary' }) +
      message('middle', 'also the cup') + call(tool, { status }) + answer('middle') + plain('last'));
    assert.deepEqual(f.sent, said('first', 'last'));
  });
}

for (const [how, row] of Object.entries({
  'a call': response({ type: 'function_call', name: 'forget_in_cairn', namespace: 'mcp__synthetic', arguments: '{}' }),
  'a call with the long name': response({ type: 'function_call', name: 'mcp__synthetic__correct_memory', arguments: '{}' }),
  'a script': script('const r = await tools.mcp__synthetic__forget_in_cairn({ id: "m" });\ntext(r);'),
  'a script that quotes the name': script('await tools["mcp__synthetic__forget_memory"]({ id: "m" });'),
})) test(`a turn that was stopped during the call has only ${how}`, async t => {
  const f = await begin(t);
  await save(f, plain('first') + ask + row + plain('last'));
  assert.deepEqual(f.sent, said('first', 'last'));
});

test('words that name such a tool are no call, and neither is a call in another conversation', async t => {
  const f = await begin(t);
  await save(f, message('middle', 'forget_memory') + output('correct_memory') +
    response({ type: 'function_call', name: 'other', arguments: '{"name":"forget_in_cairn"}' }) +
    script('await tools.exec_command({ cmd: "grep -r forget_in_cairn ." });') + call('find_in_cairn', { result: 'forget_memory' }) +
    call('correct_memory', { thread_id: 'other' }) + answer('middle'));
  assert.deepEqual(f.sent, ['forget_memory', 'middle answer']);
});

// The file is read in pieces, and a piece can end inside the row of the call.
for (const [place, length] of Object.entries({
  'far behind the question': 2 * MAX_READ,
  'across the end of a piece': MAX_READ - plain('first').length - ask.length - call('forget_memory').indexOf('forget_memory') - 4,
})) test(`the call is found ${place}`, async t => {
  const f = await begin(t);
  await save(f, plain('first') + ask + work(length) + call('forget_memory') + answer('middle'));
  assert.deepEqual(f.sent, said('first'));
  // More than one look saw the call, and the turn is on the list once.
  assert.match(await list(f), /^[a-f0-9]{64}\n$/u);
  await save(f, plain('last'));
  assert.deepEqual(f.sent, said('first', 'last'));
});

test('the rest of a turn stays out when its first part was sent before the call', async t => {
  const f = await begin(t);
  await save(f, ask, 'PreCompact');
  assert.deepEqual(f.sent, ['forget the kettle']);
  await save(f, call('forget_memory') + message('middle', 'cup'), 'PreCompact');
  // This part does not hold the call any more.
  await save(f, message('middle', 'saucer') + answer('middle') + plain('last'));
  assert.deepEqual(f.sent, ['forget the kettle', ...said('last')]);
});

test('a request that was begun before the call is repeated as it was', async t => {
  const f = await begin(t), bodies = [], send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/capture')) {
      const { sent_at, ...body } = JSON.parse(options.body);
      bodies.push(body);
      if (bodies.length === 1) throw new Error('lost reply');
    }
    return send(url, options);
  });
  await f.append(ask);
  await (await f.stop('PreCompact'))();
  assert.notEqual((await f.cursor()).pending, null);
  await save(f, call('forget_memory') + answer('middle') + plain('last'));
  assert.deepEqual(bodies[1], bodies[0]);
  assert.deepEqual(f.sent, ['forget the kettle', ...said('last')]);
});

test('a late save sees the call behind the end that its hook released', async t => {
  const f = await begin(t);
  await f.append(plain('first') + work(MAX_READ) + ask);
  const worker = await f.stop(), released = (await stat(f.transcript)).size;
  await f.append(call('forget_memory'));
  await worker();
  assert.equal((await f.cursor()).offset, released);
  assert.deepEqual(f.sent, said('first'));
});
