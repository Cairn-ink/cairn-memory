// What one account could not save is never sent to another one. The position of
// every conversation names its account by a hash.
import assert from 'node:assert/strict';
import { access, cp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { captureCursorPath } from '../lib/capture-cursor.mjs';
import { answerHash } from '../lib/turn-window.mjs';
import { assistant, bytes, computer, plugin, user } from './turn-capture-harness.mjs';

const [first, second, third] = ['first', 'second', 'third'].map(name => ({ CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-' + name }));
const turn = name => [user(`${name} question`), assistant(`${name} answer`)];

const there = file => access(file).then(() => true, () => false);
// A hook that ran out of time leaves its locks behind, and a start never waits for one.
async function clearLocks(f) {
  for (const path of [captureCursorPath(f.dataDir, f.session), join(f.dataDir, 'control')]) {
    const owner = await readFile(`${path}.lock`, 'utf8').then(text => JSON.parse(text)).catch(() => undefined);
    try { if (owner) process.kill(owner.pid, 0); } catch { await rm(`${path}.lock`, { force: true }); }
  }
}
// On a busy computer a hook can run out of time before it has written its record.
async function until(f, hook, done) {
  for (let tries = 0; tries < 30; tries++) {
    await clearLocks(f);
    await hook();
    if (done(await f.state().catch(() => ({})))) return;
  }
  assert.fail('the hook never wrote its record');
}
async function untilFrom(f, hook, done) {
  const path = captureCursorPath(f.dataDir, f.session), before = await readFile(path);
  for (let tries = 0; tries < 30; tries++) {
    await clearLocks(f);
    await hook();
    if (done(await f.state())) return;
    await writeFile(path, before);
  }
  assert.fail('the hook never finished its record');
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
  await f.save(await f.size(), 'Stop', account);
}
const later = [['synthetic-second', 'Later question'], ['synthetic-second', 'Later answer']];
const next = [['synthetic-second', 'Next question'], ['synthetic-second', 'Next answer']];

const wordsOf = f => f.bodies.flatMap(({ messages }, index) => messages.map(({ content }) => [f.tokens[index], content]));

for (const [name, before, { env = {}, noticed = 'start', portable = false, hooks = true, asked = true } = {}] of [
  ['in a new conversation', async f => { await recordedStart(f, first); f.offline = true; }],
  ['in a new conversation on Windows', async f => { await recordedStart(f, first); f.offline = true; }, { portable: true }],
  ['when only the start was recorded', async f => { await recordedStart(f, first); }, { hooks: false }],
  ['when only the first prompt was recorded', async f => { await until(f, () => f.ask(first), has('firstPromptAt')); }, { hooks: false }],
  ['when the start was not recorded', async f => { f.offline = true; }],
  ['when the start was not recorded, with one thread-pool worker', async f => { f.offline = true; }, { env: { UV_THREADPOOL_SIZE: '1' } }],
  ['in a conversation that began before the plugin', async f => { await f.write(turn('Old')); await f.start('resume', first); f.offline = true; }],
  ['after turns that were saved', async f => { await f.start('startup', first); await say(f, 'Saved', first); f.offline = true; }],
  ['after a saved turn, when no hook ran for it', async f => { await f.start('startup', first); await say(f, 'Saved', first); }, { hooks: false }],
  ['after turns that were saved on Windows', async f => { await f.start('startup', first); await say(f, 'Saved', first); f.offline = true; }, { portable: true }],
  ['when only the save itself was refused', async f => { await f.start('startup', first); f.up = false; }],
  ['when no start noticed the change', async f => { await f.start('startup', first); f.up = false; }, { noticed: 'prompt' }],
  ['when no start noticed the change on Windows', async f => { await f.start('startup', first); f.up = false; }, { noticed: 'prompt', portable: true }],
  ['when only the save noticed the change', async f => { await f.start('startup', first); f.up = false; }, { noticed: 'save' }],
  ['when only the save noticed the change on Windows', async f => { await f.start('startup', first); f.up = false; }, { noticed: 'save', portable: true }],
  ['when no hook of the first account got through', async f => { f.offline = true; }, { noticed: 'prompt', asked: false }],
]) test(`a turn that one account could not save never reaches another one, ${name}`, { timeout: 90000 }, async t => {
  const f = await computer(t, { portable });
  await before(f);
  if (hooks) await say(f, 'Private', { ...first, ...env }, { prompt: asked });
  else await f.write(turn('Private'));
  Object.assign(f, { offline: false, up: true });
  const { hostedAccount } = await f.state(), other = { ...second, ...env };
  const changed = state => state.hostedAccount !== hostedAccount;
  if (noticed === 'start') await until(f, () => f.start('resume', other), changed);
  // One prompt has to do everything, so another try begins where the first one did.
  if (noticed === 'prompt') await untilFrom(f, () => f.ask(other), state => changed(state) && has('firstPromptAt')(state) &&
    (!portable || has('hostedTarget')(state)));
  await say(f, 'Next', other, { prompt: noticed === 'start' });
  await say(f, 'Later', other, { prompt: noticed !== 'save' });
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

for (const noted of ['start', 'prompt', 'save']) test(`a position from before this version belongs to the account that uses it first, noted by the ${noted}`, { timeout: 90000 }, async t => {
  const f = await computer(t);
  await recordedStart(f, first);
  await say(f, 'Saved', first);
  await forgetAccount(f);
  // Its own saves never get through.
  f.offline = true;
  const before = await f.state();
  if (noted === 'save') await f.write(turn('Private'));
  const hook = { start: () => f.start('resume', first), prompt: () => f.ask(first), save: async () => f.save(await f.size(), 'Stop', first) }[noted];
  await until(f, hook, has('hostedAccount'));
  const { hostedAccount, ...kept } = await f.state();
  assert.deepEqual(kept, before, 'nothing else changes');
  if (noted !== 'save') await say(f, 'Private', first, { prompt: false });
  f.offline = false;
  await until(f, () => f.start('resume', second), state => state.hostedAccount !== hostedAccount);
  for (const words of ['Next', 'Later']) await say(f, words, second);
  assert.deepEqual(wordsOf(f).filter(([token]) => token === 'synthetic-second'), [...next, ...later]);
});

test('a save that stops half-way has already said whose the conversation is', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.save(10, 'Stop', first); // There is no transcript yet.
  assert.deepEqual(Object.keys(await f.state()), ['hostedAccount']);
  await f.write(turn('Private'));
  const { hostedAccount } = await f.state();
  await until(f, () => f.start('resume', second), state => state.hostedAccount !== hostedAccount);
  await say(f, 'Next', second);
  assert.deepEqual(wordsOf(f), next);
});

// Ends a hook as soon as it has written its record.
const cutOff = `--import=data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';
  const { rename } = fs;
  fs.rename = async (from, to) => { await rename(from, to); if (to === process.env.CUT_OFF) process.exit(0); };
  syncBuiltinESMExports();`)}`;
for (const noticed of ['start', 'prompt']) test(`a first save that stops half-way on Windows costs the next account nothing, noticed by the ${noticed}`, { timeout: 60000 }, async t => {
  const f = await computer(t, { portable: true });
  await f.write(turn('Private')); // Neither the start nor the prompt left a record.
  await f.save(await f.size(), 'Stop', { ...first, NODE_OPTIONS: cutOff, CUT_OFF: captureCursorPath(f.dataDir, f.session) });
  const { hostedAccount, ...rest } = await f.state();
  assert.deepEqual(rest, { captureSeen: true });
  const changed = state => state.hostedAccount !== hostedAccount;
  if (noticed === 'start') await until(f, () => f.start('resume', second), changed);
  else await untilFrom(f, () => f.ask(second), state => changed(state) && has('firstPromptAt')(state) && has('hostedTarget')(state));
  await say(f, 'Next', second, { prompt: noticed === 'start' });
  await say(f, 'Later', second);
  assert.deepEqual(wordsOf(f), [...next, ...later]);
});

// The second account comes while a hook of the first one waits for the website.
for (const portable of [false, true]) for (const hook of ['prompt', 'save']) test(`a ${hook} that began before the second account came changes nothing${portable ? ' on Windows' : ''}`, { timeout: 90000 }, async t => {
  const f = await computer(t, { portable });
  await f.start('startup', first); await say(f, 'Saved', first);
  const { hostedAccount } = await f.state();
  let state;
  f.before = async () => {
    f.before = undefined;
    await until(f, () => f.start('resume', second), ({ hostedAccount: account }) => account !== hostedAccount);
    state = await f.state();
  };
  if (hook === 'prompt') await f.ask(first);
  else { await f.write(turn('Private')); await f.save(await f.size(), 'Stop', first); }
  assert.deepEqual(await f.state(), state);
  for (const words of ['Next', 'Later']) await say(f, words, second);
  assert.deepEqual(wordsOf(f).filter(([token]) => token === 'synthetic-second'), [...next, ...later]);
  assert.equal(wordsOf(f).some(([, content]) => content.startsWith('Private')), false);
  // The first account can come back at any time.
  await until(f, () => f.start('resume', first), state => state.hostedAccount === hostedAccount);
  await say(f, 'Back', first);
  assert.deepEqual(wordsOf(f).slice(-2), [['synthetic-first', 'Back question'], ['synthetic-first', 'Back answer']]);
});

// Starts a hook that leaves this file on its way. A busy computer can end the hook before that.
async function reached(file, hook) {
  let ended = false;
  const running = hook().finally(() => { ended = true; });
  while (!await there(file)) {
    if (ended) return;
    await pause(5);
  }
  return { running };
}
// The second account comes right after a hook of the first one has looked whose position it is.
// `.done` says that the hook then read the position once more under its lock, and what was owed at that moment.
const stall = `--import=data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';
  const { access, readFile, readdir, unlink, writeFile } = fs, { STALL: position, MARK: mark, DUE: due } = process.env;
  const there = path => access(path).then(() => true, () => false); let looked = false, owed;
  fs.readFile = async (path, ...rest) => { const found = await readFile(path, ...rest);
    if (path !== position) return found;
    if (looked) { if (await there(position + '.lock')) owed ??= due ? await readdir(due) : []; return found; }
    looked = true; await writeFile(mark + '.seen', '');
    while (!await there(mark + '.go')) await new Promise(done => setTimeout(done, 5));
    return found; };
  fs.unlink = async path => { await unlink(path);
    if (owed && path === position + '.lock') await writeFile(mark + '.done', JSON.stringify(owed)); };
  syncBuiltinESMExports();`)}`;
for (const portable of [false, true]) for (const hook of ['start', 'prompt', 'save', 'save without a size']) test(`a ${hook} that looked just before the second account came changes nothing${portable ? ' on Windows' : ''}`, { timeout: 60000 }, async t => {
  const f = await computer(t, { portable }), path = captureCursorPath(f.dataDir, f.session);
  await f.write(turn('Old'));
  // The hook would take the conversation over from another account that it saw.
  await until(f, () => f.start('startup', third), has('hostedAccount'));
  const before = await readFile(path), { hostedAccount } = JSON.parse(before);
  await f.write(turn('Private'));
  await until(f, () => f.start('resume', second), state => state.hostedAccount !== hostedAccount);
  const after = await readFile(path);
  await f.write([{ type: 'system', subtype: 'turn_duration' }]);
  const end = await f.size();
  // The hook has to get through, so a try that ran out of time does not count.
  for (let tries = 0, done = false; !done; tries++) {
    assert.ok(tries < 30, 'the hook never got that far');
    const mark = join(f.workspace.path, `try-${tries}`), env = { ...first, NODE_OPTIONS: stall, STALL: path, MARK: mark };
    await clearLocks(f);
    await writeFile(path, before);
    const late = await reached(`${mark}.seen`, { start: () => f.start('resume', env), prompt: () => f.ask(env),
      save: () => f.save(end, 'Stop', env), 'save without a size': () => f.save(undefined, 'Stop', env) }[hook]);
    await writeFile(path, after);
    await writeFile(`${mark}.go`, '');
    await late?.running;
    done = await there(`${mark}.done`);
  }
  assert.deepEqual(await f.state(), JSON.parse(after));
  for (const words of ['Next', 'Later']) await say(f, words, second);
  assert.deepEqual(wordsOf(f), [...next, ...later]);
});

// Leaves a file once this save looks at the transcript, which is where it begins to wait.
const lookout = `--import=data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';
  const { stat, writeFile } = fs;
  fs.stat = async (path, ...rest) => { const found = await stat(path, ...rest);
    if (path === process.env.LOOKOUT) await writeFile(path + '.seen', ''); return found; };
  syncBuiltinESMExports();`)}`;
// A save also waits for the last lines of its turn, before it asks anything.
test('a save that waited for its answer while the second account came changes nothing', { timeout: 120000 }, async t => {
  for (let tries = 0; tries < 5; tries++) {
    const f = await computer(t);
    await f.start('startup', first);
    await f.write([user('Private question')]);
    const { hostedAccount } = await f.state().catch(() => ({}));
    const size = await f.size(), { running: saving } = await reached(`${f.transcript}.seen`, () => f.save(size, 'Stop',
      { ...first, NODE_OPTIONS: lookout, LOOKOUT: f.transcript }, { answer: answerHash('Private answer') })) ?? {};
    assert.ok(saving, 'a save has no time limit');
    const up = performance.now();
    await until(f, () => f.start('resume', second), state => state.hostedAccount !== undefined && state.hostedAccount !== hostedAccount);
    const state = await f.state();
    await f.write([assistant('Private answer')]);
    const took = performance.now() - up;
    await saving;
    if (took > 2500) continue; // This computer was too slow: the save did not wait any more.
    assert.deepEqual(await f.state(), state);
    assert.deepEqual(wordsOf(f), []);
    return;
  }
  assert.fail('this computer was too slow every time');
});

for (const ahead of [90_000, 3 * 3600_000]) test(`a clock that was set back by ${ahead / 1000} seconds keeps no account out`, { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start('startup', first); await say(f, 'Saved', first);
  const { hostedAccount, ...state } = await f.state(), at = new Date(Date.now() + ahead).toISOString();
  await writeFile(captureCursorPath(f.dataDir, f.session), JSON.stringify({ ...state, startedAt: at, firstPromptAt: at, hostedAccount }));
  for (const words of ['Next', 'Later']) await say(f, words, second, { prompt: false });
  await say(f, 'Back', first, { prompt: false });
  assert.deepEqual(wordsOf(f).slice(2), later);
});

// What is owed is found by the name of the transcript.
test('what an earlier conversation owes belongs to its account from the first try on', { timeout: 90000 }, async t => {
  const f = await computer(t); f.session = 'transcript';
  await f.start('startup', first); await say(f, 'Saved', first);
  f.offline = true; await say(f, 'Private', first);
  // The version before this one left it like that. A new conversation tries it again.
  await forgetAccount(f);
  await f.run('hook.mjs', ['start'], { hook_event_name: 'SessionStart', source: 'startup', session_id: 'synthetic-new' }, first);
  f.offline = false;
  assert.match((await f.state()).hostedAccount, /^[a-f0-9]{64}$/u);
  for (const words of ['Next', 'Later']) await say(f, words, second, { prompt: false });
  assert.deepEqual(wordsOf(f).filter(([token]) => token === 'synthetic-second'), later);
});

test('making up for the first account leaves the position of the second one', { timeout: 90000 }, async t => {
  const f = await computer(t); f.session = 'transcript';
  await f.start('startup', first); await say(f, 'Saved', first);
  const { hostedAccount } = await f.state();
  f.offline = true; await say(f, 'Private', first);
  const due = join(f.dataDir, 'capture-due'), owes = () => readdir(due), [ofFirst] = await owes();
  // The second account goes on in the same window, so no start drops what the first one owes.
  await until(f, () => f.ask(second), state => state.hostedAccount !== hostedAccount);
  await say(f, 'Next', second, { prompt: false }); f.offline = false;
  const state = await f.state();
  assert.equal((await owes()).length, 2);
  const mark = join(f.workspace.path, 'made-up');
  await writeFile(`${mark}.go`, '');
  await f.run('hook.mjs', ['start'], { hook_event_name: 'SessionStart', source: 'startup', session_id: 'synthetic-new' },
    { ...first, NODE_OPTIONS: stall, STALL: captureCursorPath(f.dataDir, f.session), MARK: mark, DUE: due });
  const atThatLook = JSON.parse(await readFile(`${mark}.done`, 'utf8').catch(() => '[]'));
  assert.ok(atThatLook.includes(ofFirst), 'the turn was not settled before the look at the position');
  // Nothing is owed any more: the first account's turn was looked at, and a start drops what others owe.
  assert.deepEqual([await f.state(), await owes()], [state, []]);
  await say(f, 'Later', second, { prompt: false });
  assert.deepEqual(wordsOf(f).slice(2), [...next, ...later]);
});

test('making up a turn that no save ever looked at says whose it is', { timeout: 90000 }, async t => {
  const f = await computer(t); f.session = 'transcript';
  await f.write(turn('Private'));
  // The worker of the save ends at once, and the next conversation cannot reach the server.
  f.plugin = join(f.workspace.path, 'plugin');
  for (const directory of ['lib', 'scripts']) await cp(join(plugin, directory), join(f.plugin, directory), { recursive: true });
  await writeFile(join(f.plugin, 'scripts/hook.mjs'), 'process.exit(0);\n');
  await f.launch('Stop', first);
  f.plugin = plugin;
  assert.equal((await readdir(join(f.dataDir, 'capture-due'))).length, 1);
  await assert.rejects(f.state(), { code: 'ENOENT' });
  f.offline = true;
  await f.run('hook.mjs', ['start'], { hook_event_name: 'SessionStart', source: 'startup', session_id: 'synthetic-new' }, first);
  f.offline = false;
  for (const words of ['Next', 'Later']) await say(f, words, second, { prompt: false });
  assert.deepEqual(wordsOf(f), later);
});

for (const measured of [true, false]) test(`a late save of the first account leaves what the second one still owes${measured ? '' : ', also when it names no size'}`, { timeout: 90000 }, async t => {
  const f = await computer(t), owed = async () => (await readdir(join(f.dataDir, 'capture-due'))).length;
  f.session = 'transcript';
  await f.start('startup', first); await say(f, 'Saved', first);
  const { hostedAccount } = await f.state(), late = await f.size();
  await until(f, () => f.start('resume', second), state => state.hostedAccount !== hostedAccount);
  f.offline = true; await say(f, 'Next', second, { prompt: false }); f.offline = false;
  const state = await f.state();
  await f.save(measured ? late : undefined, 'Stop', first);
  assert.deepEqual([await f.state(), await owed()], [state, 1]);
  await f.run('hook.mjs', ['start'], { hook_event_name: 'SessionStart', source: 'startup', session_id: 'synthetic-new' }, second);
  assert.deepEqual(wordsOf(f).slice(2), next);
  assert.equal(await owed(), 0);
});

test('a late save of the first account does not use up the first prompt of the second one on Windows', { timeout: 90000 }, async t => {
  const f = await computer(t, { portable: true }), length = async () => (await readFile(f.transcript)).length;
  await f.start('startup', first); await say(f, 'Saved', first);
  const { hostedAccount } = await f.state(), late = await length();
  await until(f, () => f.start('resume', second), state => state.hostedAccount !== hostedAccount);
  const state = await f.state();
  await f.save(late, 'Stop', first);
  assert.deepEqual(await f.state(), state);
  await say(f, 'Next', second);
  assert.deepEqual(wordsOf(f).slice(-2), next);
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
  await f.write(turn('Private')); await f.save(await f.size(), 'Stop', second);
  f.offline = false;
  await say(f, 'Later', first);
  assert.deepEqual(wordsOf(f), [['synthetic-first', 'Saved question'], ['synthetic-first', 'Saved answer'],
    ['synthetic-first', 'Later question'], ['synthetic-first', 'Later answer']]);
});
