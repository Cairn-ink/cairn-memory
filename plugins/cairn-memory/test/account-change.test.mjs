// What one account could not save is never sent to another one. The position of
// every conversation names its account by a hash.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { captureCursorPath } from '../lib/capture-cursor.mjs';
import { assistant, computer, user } from './turn-capture-harness.mjs';

const first = { CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-first' }, second = { CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-second' };
const turn = name => [user(`${name} question`), assistant(`${name} answer`)];

// On a busy computer a hook can run out of time before it has written its record.
async function until(f, hook, done) {
  for (let tries = 0; tries < 30; tries++) {
    await hook();
    if (done(await f.state().catch(() => ({})))) return;
  }
  assert.fail('the hook never wrote its record');
}
const has = key => state => state[key] !== undefined;
// A start is recorded once the computer knows from an earlier conversation that
// saving is not paused.
async function recordedStart(f, account) {
  await until(f, async () => {
    await f.ask(account, { session_id: 'synthetic-earlier' });
    await f.start('startup', account);
  }, has('startPending'));
}
// A whole turn: the prompt's hook, the text, and the save when it ends.
async function say(f, name, account, { prompt = true } = {}) {
  if (prompt) await until(f, () => f.ask(account), has('firstPromptAt'));
  await f.write(turn(name));
  await f.save(undefined, 'Stop', account).catch(() => {});
}
const later = [['synthetic-second', 'Later question'], ['synthetic-second', 'Later answer']];
const next = [['synthetic-second', 'Next question'], ['synthetic-second', 'Next answer']];

const wordsOf = f => f.bodies.flatMap(({ messages }, index) => messages.map(({ content }) => [f.tokens[index], content]));

for (const [name, before, { env = {}, noticed = 'start', portable = false, hooks = true } = {}] of [
  ['in a new conversation', async f => { await recordedStart(f, first); f.offline = true; }],
  ['in a new conversation on Windows', async f => { await recordedStart(f, first); f.offline = true; }, { portable: true }],
  ['when only the start was recorded', async f => { await recordedStart(f, first); }, { hooks: false }],
  ['when the start was not recorded', async f => { f.offline = true; }],
  ['when the start was not recorded, with one thread-pool worker', async f => { f.offline = true; }, { env: { UV_THREADPOOL_SIZE: '1' } }],
  ['in a conversation that began before the plugin', async f => { await f.write(turn('Old')); await f.start('resume', first); f.offline = true; }],
  ['after turns that were saved', async f => { await f.start('startup', first); await say(f, 'Saved', first); f.offline = true; }],
  ['after turns that were saved on Windows', async f => { await f.start('startup', first); await say(f, 'Saved', first); f.offline = true; }, { portable: true }],
  ['when only the save itself was refused', async f => { await f.start('startup', first); f.up = false; }],
  ['when no start noticed the change', async f => { await f.start('startup', first); f.up = false; }, { noticed: 'prompt' }],
  ['when no start noticed the change on Windows', async f => { await f.start('startup', first); f.up = false; }, { noticed: 'prompt', portable: true }],
  ['when only the save noticed the change', async f => { await f.start('startup', first); f.up = false; }, { noticed: 'save' }],
  ['when only the save noticed the change on Windows', async f => { await f.start('startup', first); f.up = false; }, { noticed: 'save', portable: true }],
]) test(`a turn that one account could not save never reaches another one, ${name}`, { timeout: 90000 }, async t => {
  const f = await computer(t, { portable });
  await before(f);
  if (hooks) await say(f, 'Private', { ...first, ...env });
  else await f.write(turn('Private'));
  Object.assign(f, { offline: false, up: true });
  const { hostedAccount } = await f.state(), other = { ...second, ...env };
  if (noticed !== 'save') await until(f, () => noticed === 'start' ? f.start('resume', other) : f.ask(other),
    state => state.hostedAccount !== hostedAccount);
  for (const words of ['Next', 'Later']) await say(f, words, other, { prompt: noticed !== 'save' });
  const sent = wordsOf(f);
  // The start or the prompt sees the change first. Otherwise the turn that is just ending is left out too.
  assert.deepEqual(sent.filter(([token]) => token === 'synthetic-second'), noticed === 'save' ? later : [...next, ...later]);
  assert.ok(sent.every(([token, content]) => token === 'synthetic-first' || !content.startsWith('Private')));
});

test('one account loses nothing, also in a conversation from before this version', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await recordedStart(f, first);
  // The state files of 0.3.14 name no account on this system.
  await forgetAccount(f);
  await say(f, 'First', first);
  await forgetAccount(f);
  f.offline = true; await say(f, 'Second', first);
  f.offline = false; await f.start('resume', first); await say(f, 'Third', first);
  assert.deepEqual(f.texts(), [['First question', 'First answer'], ['Second question', 'Second answer', 'Third question', 'Third answer']]);
  assert.match((await f.state()).hostedAccount, /^[a-f0-9]{64}$/u);
});

const forgetAccount = async f => {
  const { hostedAccount, ...state } = await f.state();
  assert.match(hostedAccount, /^[a-f0-9]{64}$/u);
  await writeFile(captureCursorPath(f.dataDir, f.session), JSON.stringify(state));
};

test('a position from before this version belongs to the account that uses it first', { timeout: 90000 }, async t => {
  const f = await computer(t);
  await recordedStart(f, first);
  await say(f, 'Saved', first);
  await forgetAccount(f);
  // Its own saves never get through, so only the start can say whose it is.
  f.offline = true;
  const before = await f.state();
  await until(f, () => f.start('resume', first), has('hostedAccount'));
  const { hostedAccount, ...kept } = await f.state();
  assert.deepEqual(kept, before, 'nothing else changes');
  await say(f, 'Private', first);
  f.offline = false;
  await until(f, () => f.start('resume', second), state => state.hostedAccount !== hostedAccount);
  for (const words of ['Next', 'Later']) await say(f, words, second);
  assert.deepEqual(wordsOf(f).filter(([token]) => token === 'synthetic-second'), [...next, ...later]);
});

test('a save that stops half-way has already said whose the conversation is', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.save(10, 'Stop', first); // There is no transcript yet.
  assert.deepEqual(Object.keys(await f.state()).sort(), ['captureSeen', 'hostedAccount']);
  await f.write(turn('Private'));
  const { hostedAccount } = await f.state();
  await until(f, () => f.start('resume', second), state => state.hostedAccount !== hostedAccount);
  await say(f, 'Next', second);
  assert.deepEqual(wordsOf(f), next);
});

for (const failed of [false, true]) test(`a late save of the first account changes nothing for the second one${failed ? ', whose own save failed' : ''}`, { timeout: 90000 }, async t => {
  const f = await computer(t), length = async () => (await readFile(f.transcript)).length;
  await f.start('startup', first);
  await f.write(turn('Private'));
  const late = await length();
  const { hostedAccount } = await f.state().catch(() => ({}));
  await until(f, () => f.start('resume', second), state => state.hostedAccount !== undefined && state.hostedAccount !== hostedAccount);
  f.up = !failed;
  await f.write(turn('Next')); await f.save(await length(), 'Stop', second);
  f.up = true;
  await f.save(late, 'Stop', first);
  await f.write(turn('Later')); await f.save(await length(), 'Stop', second);
  assert.deepEqual(wordsOf(f), [...next, ...(failed ? next : []), ...later]);
});

test('a save that fails has noted the change of account', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start('startup', first); await say(f, 'Saved', first);
  // Neither a start nor a prompt could note it, and the network is down.
  f.offline = true;
  await f.write(turn('Private')); await f.save(undefined, 'Stop', second);
  f.offline = false;
  await say(f, 'Later', first);
  assert.deepEqual(wordsOf(f), [['synthetic-first', 'Saved question'], ['synthetic-first', 'Saved answer'],
    ['synthetic-first', 'Later question'], ['synthetic-first', 'Later answer']]);
});
