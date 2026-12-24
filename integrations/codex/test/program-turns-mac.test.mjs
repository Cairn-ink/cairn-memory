// The same as program-turns.test.mjs on a Mac, where only the arguments in the list of programs show
// who started Codex. What can be `codex exec resume` is not saved, also not later together with the
// next words of the person, and status counts the conversation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { unreadCount } from '../installed-state.mjs';
import { detectDarwinHost } from '../running-host-darwin.mjs';
import { countUnclearRuns } from '../unclear-runs.mjs';
import { item } from './helpers.mjs';
import { unchecked } from './unchecked-host.mjs';

const START = 'Thu Dec 24 01:02:03 2026';
/** What ps and lsof say about a hook and the Codex programs above it, closest first, by their arguments. */
const mac = (host, commands) => () => {
  const all = [[1, 0, '/sbin/launchd'], [200, 1, '-zsh'],
    ...commands.map((args, index) => [400 - index, index === commands.length - 1 ? 200 : 399 - index, host.binaryPath, args])];
  return detectDarwinHost({ pid: 400, identity: async () => host.identity, file: async () => ({ dev: 1n, ino: 2n }),
    list: async (file, options) => file.endsWith('lsof') ? `p400\nftxt\nD0x1\ni2\nn${host.binaryPath}\n` :
      options.includes('-A') ? all.map(([pid, parent, name]) => `${pid} ${parent} ${START} ${name}\n`).join('') :
        options.at(-1).split(',').map(Number).map(pid => all.find(([id]) => id === pid)).map(([pid, , name, args]) => `${pid} ${START} ${name} ${args}\n`).join('') });
};
const said = (...names) => names.flatMap(name => [name + ' question', name + ' answer']);
const rows = (name, id) => [item(name + ' question', 1), item(name + ' answer', 2, 'assistant')]
  .map(text => text.replace('"turn_id":"synthetic-turn"', '"turn_id":' + JSON.stringify(id))).join('');
async function turn(f, name, commands, { killed = false } = {}) {
  const input = { turn_id: 'turn-' + name }, options = { detectHost: mac(f.host, commands) };
  await f.hook('UserPromptSubmit', input, options);
  await f.append(rows(name, input.turn_id));
  if (!killed) await (await f.stop('Stop', input, { ...options, slowAt: 5000 }))?.();
}
const PERSON = ['hello'], counted = f => countUnclearRuns(dirname(f.installation));

for (const [who, commands] of [
  ['a program that goes on with the conversation', ['exec resume --last go on']],
  ['a test that a program runs, with a server of its own', ['app-server', 'exec run the tests and resume']],
  ['a person whose question reads like it', ['exec the plan and resume where we were']],
]) for (const killed of [false, true]) test(`the turn of ${who} is not sent later${killed ? ', also when it was cut off' : ''}`, async t => {
  const f = await unchecked(t);
  await turn(f, 'First', PERSON);
  await turn(f, 'Unclear', commands, { killed });
  assert.equal(await counted(f), killed ? undefined : '1');
  await turn(f, 'Next', PERSON);
  assert.deepEqual(f.sent, said('First', 'Next'));
  assert.equal(await unreadCount(f.root), 0);
});

// Codex's own server runs what is typed in a terminal. There the words of the question do not count.
for (const commands of [['app-server --managed-daemon', 'exec the plan and resume where we were'], ['exec the plan'], ['resume --last']])
  test(`the turn of a person is sent: codex ${commands.join(', above it codex ')}`, async t => {
    const f = await unchecked(t);
    await turn(f, 'First', PERSON);
    await turn(f, 'Mine', commands);
    assert.deepEqual(f.sent, said('First', 'Mine'));
    assert.equal(await counted(f), undefined);
  });

test('a program that nobody can look at any more leaves its turn to the next save', async t => {
  // Codex was updated while `codex exec resume` ran: its file is gone, and macOS does not show who it was.
  // This is written down in docs/limitations.md.
  const f = await unchecked(t), input = { turn_id: 'turn-Program' }, gone = { detectHost: async () => undefined };
  await turn(f, 'First', PERSON);
  await f.hook('UserPromptSubmit', input, gone);
  await f.append(rows('Program', input.turn_id));
  assert.equal(await f.stop('Stop', input, gone), undefined);
  await turn(f, 'Next', PERSON);
  assert.deepEqual(f.sent, said('First', 'Program', 'Next'));
});
