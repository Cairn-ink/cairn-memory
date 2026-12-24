// `codex exec resume` goes on with a conversation that a person began, and Codex writes its
// turn into the same file. That turn is not saved, neither now nor together with the next
// words of the person. Codex gives its id to the hooks of the run and writes it with every
// message. The hooks keep a hash of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { privateWrite } from '../../client/private-state.mjs';
import { unreadCount } from '../installed-state.mjs';
import { item } from './helpers.mjs';
import { unchecked } from './unchecked-host.mjs';

const said = (...names) => names.flatMap(name => [name + ' question', name + ' answer']);
const rows = (name, turn, extras) => [item(name + ' question', 1), item(name + ' answer', 2, 'assistant', extras)]
  .map(text => text.replace('"turn_id":"synthetic-turn"', '"turn_id":' + JSON.stringify(turn))).join('');
const noted = f => readFile(f.cp.replace(/\.json$/, '.left-out'), 'utf8').catch(error => { assert.equal(error.code, 'ENOENT'); });

// One turn. `lost`: the computer went off before the text was sent. `killed`: no hook ran at its end.
async function turn(f, name, { program = false, lost = false, killed = false, extras } = {}) {
  const input = { turn_id: 'turn-' + name }, options = program ? { detectHost: async () => ({ ...f.host, execSession: true }) } : {};
  await f.hook('UserPromptSubmit', input, options);
  await f.append(rows(name, input.turn_id, extras));
  if (killed) return;
  const worker = await f.stop('Stop', input, options);
  assert.equal(worker !== undefined, !program || f.config.captureExec);
  if (!lost) await worker?.();
}

test('the turn of a program is never sent, and the words of the person around it are', async t => {
  const f = await unchecked(t);
  await turn(f, 'First');
  await turn(f, 'Waiting', { lost: true });
  await turn(f, 'Program', { program: true });
  assert.deepEqual(f.sent, said('First'));
  await turn(f, 'Next');
  await turn(f, 'Second program', { program: true });
  await turn(f, 'Last');
  assert.deepEqual(f.sent, said('First', 'Waiting', 'Next', 'Last'));
  // Both hooks of a run note it: one of them can have been cut off.
  const lines = (await noted(f)).split('\n');
  assert.deepEqual([lines.length, new Set(lines).size, lines[0], lines.at(-1)], [5, 3, lines[1], '']);
  for (const line of lines.slice(0, -1)) assert.match(line, /^[a-f0-9]{64}$/u);
  // The person is not told that something could not be read.
  assert.equal(await unreadCount(f.root), 0);
});

for (const between of [false, true]) test(`a program that was cut off is left out up to the next words of the person${
  between ? ', also when a save has ended in between' : ''}`, async t => {
  const f = await unchecked(t);
  await turn(f, 'First');
  // What Cairn cannot read in there does not stop the conversation.
  await turn(f, 'Program', { program: true, killed: true, extras: { phase: { future: true } } });
  // With nothing to send, the hook itself moves on over the turn.
  if (between) assert.equal(await f.stop('PreCompact', { turn_id: 'turn-Next' }), undefined);
  assert.equal((await f.cursor()).offset === (await stat(f.transcript)).size, between);
  // Codex went on with the run by itself, in a turn that no hook has seen.
  await f.append(rows('Unseen', 'turn-Unseen').split('\n')[1] + '\n');
  await turn(f, 'Next');
  assert.deepEqual(f.sent, said('First', 'Next'));
  assert.equal((await f.cursor()).status, 'idle');
});

test('the turn of a program from a time when nothing was saved stays out when that time is made up', async t => {
  const f = await unchecked(t);
  await turn(f, 'First');
  await f.verdict('changed');
  const options = { detectHost: async () => ({ ...f.host, execSession: true }) };
  const say = async (name, extra) => {
    await f.hook('UserPromptSubmit', { turn_id: 'turn-' + name }, extra);
    await f.append(rows(name, 'turn-' + name));
    assert.equal(await f.stop('Stop', { turn_id: 'turn-' + name }, extra), undefined);
  };
  await say('Waiting');
  await say('Program', options);
  assert.deepEqual(f.sent, said('First'));
  await f.verdict('qualified');
  await turn(f, 'Next');
  assert.deepEqual(f.sent, said('First', 'Waiting', 'Next'));
});

test('a request that is repeated after the turn of a program is the same request', async t => {
  const f = await unchecked(t), bodies = [], send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/capture')) {
      const { sent_at, ...body } = JSON.parse(options.body);
      bodies.push(body);
      if (bodies.length === 1) throw new Error('lost reply');
    }
    return send(url, options);
  });
  await turn(f, 'First');
  assert.equal((await f.cursor()).pending !== null, true);
  await turn(f, 'Program', { program: true });
  await turn(f, 'Next');
  assert.deepEqual(bodies[1], bodies[0]);
  assert.deepEqual(f.sent, said('First', 'Next'));
});

test('nothing is noted where the turn is saved anyway, or where the conversation has no position', async t => {
  const f = await unchecked(t);
  await turn(f, 'Program', { program: true });
  assert.equal(await noted(f), undefined);
  await assert.rejects(stat(f.cp), { code: 'ENOENT' });
  await turn(f, 'First');
  assert.deepEqual(f.sent, said('First'));
  f.config.captureExec = true;
  await privateWrite(f.installation, JSON.stringify(f.config));
  await turn(f, 'Wanted', { program: true });
  assert.deepEqual(f.sent, said('First', 'Wanted'));
  assert.equal(await noted(f), undefined);
});
