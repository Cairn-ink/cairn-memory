// Claude Code calls its hooks before it has written the last lines of a turn. How long a
// save waits for them, and where its turn ends then. The clock and the file are made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { answerHash, endOfTurn } from '../lib/turn-window.mjs';

const line = record => JSON.stringify(record) + '\n';
const user = (content, promptId) => line({ type: 'user', promptId, promptSource: 'typed', message: { role: 'user', content } });
const tool = promptId => line({ type: 'user', promptId, message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } });
const assistant = (text, id = text) => line({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });
const length = (...lines) => Buffer.byteLength(lines.join(''));

// `later` holds [milliseconds, text] of what is written while the save waits.
async function wait(before, later, input, { fails } = {}) {
  let now = 0, reads = 0;
  const text = () => Buffer.from([...before, ...later.filter(([at]) => at <= now).map(([, added]) => added)].join(''));
  const end = await endOfTurn({
    size: async () => { if (now >= fails) throw new Error('synthetic'); return text().length; },
    read: async (from, to) => { reads += 1; return text().subarray(from, to); },
  }, { turn_size: length(...before), hook_event_name: 'Stop', ...input }, { now: () => now, wait: async ms => { now += ms; } });
  return { end, now, reads };
}
const answered = (text, prompt_id) => ({ answer: answerHash(text), prompt_id });

test('an answer that is there already ends the wait at once', async () => {
  const lines = [user('q', 'one'), assistant('Done.')];
  assert.deepEqual(await wait(lines, [], answered('Done.', 'one')), { end: length(...lines), now: 0, reads: 1 });
});

test('an answer that comes later is waited for', async () => {
  const first = [user('q', 'one')], last = assistant('Done.');
  assert.deepEqual(await wait(first, [[230, last]], answered('Done.', 'one')), { end: length(...first, last), now: 250, reads: 3 });
  // In two records of one message, the second one a little later.
  const [half, rest] = [assistant('Done', 'm'), assistant('and dusted.', 'm')];
  assert.deepEqual(await wait(first, [[90, half], [190, rest]], answered('Done\nand dusted.', 'one')), { end: length(...first, half, rest), now: 200, reads: 5 });
});

test('half a line is no answer yet', async () => {
  const first = [user('q', 'one')], last = assistant('Done.');
  for (const cut of [5, 1]) {
    const { end, now } = await wait(first, [[90, last.slice(0, -cut)], [190, last.slice(-cut)]], answered('Done.', 'one'));
    assert.deepEqual([end, now], [length(...first, last), 200]);
  }
});

test('the same words at the end of the turn before are not this answer', async () => {
  const before = [user('q', 'one'), assistant('OK', 'a')], turn = [user('again', 'two'), assistant('OK', 'b')];
  assert.deepEqual(await wait(before, [[190, turn.join('')]], answered('OK', 'two')), { end: length(...before, ...turn), now: 200, reads: 3 });
  // The name of the turn stands in every line that is not Claude's, also in what a tool answered.
  const long = [user('q', 'two'), assistant('Looking', 'a'), tool('two'), assistant('OK', 'b')];
  assert.equal((await wait(long, [], answered('OK', 'two'))).now, 0);
  // Where nothing tells whose answer it is, a moment without new lines has to do: when the
  // transcript or the hook names no turn, and when the turn before began too far back.
  const far = [user('q', 'one'), line({ type: 'progress', note: 'x'.repeat(1_048_576) }), assistant('OK', 'a')];
  for (const [lines, prompt] of [[[user('q'), assistant('OK', 'a')], 'two'], [before], [far, 'two']]) {
    assert.deepEqual(await wait(lines, [], answered('OK', prompt)), { end: length(...lines), now: 500, reads: 1 });
    const { end, now } = await wait(lines, [[190, turn.join('')]], answered('OK', prompt));
    assert.deepEqual([end, now], prompt ? [length(...lines, ...turn), 200] : [length(...lines), 200]);
  }
});

test('a line that names no turn does not begin the next one', async () => {
  const first = [user('q', 'one'), assistant('Before')], own = user('mine'), last = assistant('Done.');
  assert.equal((await wait(first, [[90, own], [190, last]], answered('Done.', 'two'))).end, length(...first, own, last));
});

test('the next prompt ends the wait, and its line belongs to the next save', async () => {
  const first = [user('q', 'one')], last = assistant('Something else'), next = user('next', 'two');
  assert.deepEqual(await wait(first, [[90, last], [140, next + assistant('Done.')]], answered('Done.', 'one')),
    { end: length(...first, last), now: 150, reads: 4 });
});

test('an answer that never comes only makes the save late', async () => {
  const first = [user('q', 'one')];
  assert.deepEqual(await wait(first, [], answered('Done.', 'one')), { end: length(...first), now: 3000, reads: 1 });
  const other = assistant('Something else');
  assert.equal((await wait(first, [[90, other]], answered('Done.', 'one'))).end, length(...first, other));
});

test('without an answer to wait for, a save takes what is there', async () => {
  const first = [user('q', 'one')];
  assert.deepEqual(await wait(first, [[90, assistant('Done.')]], {}), { end: length(...first), now: 0, reads: 0 });
});

test('before a compaction the file has to be quiet for half a second', async () => {
  const first = [user('q', 'one')], steps = [90, 540, 990].map(at => [at, assistant(`at ${at}`)]);
  assert.deepEqual(await wait(first, steps, { hook_event_name: 'PreCompact' }), { end: length(...first, ...steps.map(([, text]) => text)), now: 1500, reads: 3 });
  // Not for longer than three seconds.
  const busy = Array.from({ length: 20 }, (_, index) => [index * 400, assistant(`step ${index}`)]);
  assert.equal((await wait(first, busy, { hook_event_name: 'PreCompact' })).now, 3000);
});

test('a transcript that cannot be read ends where the launcher measured it', async () => {
  const first = [user('q', 'one')], last = assistant('Something else');
  for (const fails of [0, 100, 1000])
    assert.equal((await wait(first, [[90, last]], answered('Done.', 'one'), { fails })).end, length(...first), String(fails));
});

test('without a measured size the end is not known', async () => {
  for (const turn_size of [undefined, null, -1, 1.5, '12']) assert.equal((await wait([user('q')], [], { turn_size })).end, undefined);
});
