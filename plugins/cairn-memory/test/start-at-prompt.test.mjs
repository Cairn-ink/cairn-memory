// After a pause, the first save must know where a conversation began. The start hook
// has one second to write that down. When it could not, the first prompt does it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { captureCursorPath } from '../lib/capture-cursor.mjs';
import { setPaused } from '../lib/control-state.mjs';
import { withFileLock } from '../lib/file-lock.mjs';
import { assistant, bytes, computer, user } from './turn-capture-harness.mjs';

const turn = name => [user(`${name} question`), assistant(`${name} answer`)];
const said = (...names) => names.flatMap(name => [`${name} question`, `${name} answer`]);
const old = records => records.map(record => ({ ...record, timestamp: '2026-11-10T00:00:00.000Z' }));
const pause = async f => { await setPaused(f.dataDir, true); await setPaused(f.dataDir, false); };
// The start hook never runs here. The computer has paused and resumed before, and an
// earlier conversation has seen that the website is not paused.
async function computerAfterPause(t, options) {
  const f = await computer(t, options);
  await f.ask({}, { session_id: 'synthetic-earlier' });
  await pause(f);
  return f;
}
// On a busy computer this hook can run out of time as well. Then it is as if it never ran.
async function ask(f, recorded = state => state.firstPromptAt !== undefined, before = () => {}, more = {}) {
  for (let tries = 0; tries < 30; tries++) {
    await before();
    await f.ask({}, more);
    const state = await f.state().catch(() => ({}));
    if (recorded(state)) return state;
    await rm(captureCursorPath(f.dataDir, f.session), { force: true });
  }
  assert.fail('the hook never wrote its record');
}
const began = state => state.startPending === true || state.startOffset !== undefined;
async function say(f, name, recorded) {
  await ask(f, recorded);
  await f.write(turn(name));
  await f.save();
}
const words = f => f.texts().flat();

test('a new conversation keeps its first turn', { timeout: 60000 }, async t => {
  const f = await computerAfterPause(t);
  await say(f, 'First', began);
  await say(f, 'Second');
  assert.deepEqual(words(f), said('First', 'Second'));
});

// The start hook ends itself after one second, wherever it is. Nobody removes its locks.
// A message without words asks the website nothing, so nothing else clears them on the way.
for (const [left, prompt] of [[['conversation']], [['computer']], [['conversation', 'computer']], [['computer'], '']])
  test(`a start that ended while it held the lock of the ${left.join(' and of the ')} costs no turn${
    prompt === '' ? ', also when the first message has no words' : ''}`, { timeout: 60000 }, async t => {
    const f = await computerAfterPause(t), path = captureCursorPath(f.dataDir, f.session);
    const { pid } = spawnSync(process.execPath, ['-e', '']);
    await ask(f, began, async () => {
      for (const name of left) await writeFile(name === 'computer' ? join(f.dataDir, 'control.lock') : `${path}.lock`,
        JSON.stringify({ pid, token: randomUUID() }), { mode: 0o600 });
    }, prompt === undefined ? {} : { prompt });
    await f.write(turn('First'));
    await f.save();
    assert.deepEqual(words(f), said('First'));
  });

test('a save that only noted the account costs no turn', { timeout: 60000 }, async t => {
  const f = await computerAfterPause(t), path = captureCursorPath(f.dataDir, f.session);
  f.offline = true; await f.save(0, 'PreCompact'); f.offline = false;
  const { hostedAccount, ...rest } = await f.state();
  assert.deepEqual(rest, {});
  await ask(f, began, () => writeFile(path, JSON.stringify({ hostedAccount }), { mode: 0o600 }));
  await f.write(turn('First'));
  await f.save();
  assert.deepEqual(words(f), said('First'));
});

test('a copy of an older conversation keeps its first turn, and nothing that was copied', { timeout: 60000 }, async t => {
  const f = await computerAfterPause(t);
  assert.equal((await ask(f, began)).startPending, true);
  await f.write([...old(turn('Copied')), ...turn('First')]);
  await f.save();
  assert.deepEqual(words(f), said('First'));
});

// This needs no answer of the website about a pause, now or before.
test('nothing that is copied into an empty file is sent', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await pause(f);
  await f.write([]);
  f.offline = true;
  assert.equal((await ask(f, began)).startOffset, 0);
  f.offline = false;
  await f.write([...old(turn('Copied')), ...turn('First')]);
  await f.save();
  assert.deepEqual(words(f), said('First'));
  assert.equal(f.bodies[0].window.initial, false);
  await say(f, 'Second');
  assert.deepEqual(words(f), said('First', 'Second'));
});

test('an older conversation that was never saved goes on from this prompt', { timeout: 60000 }, async t => {
  const f = await computerAfterPause(t);
  const before = turn('Unsaved');
  await f.write(before);
  const { offset, startOffset } = await ask(f, began);
  assert.deepEqual([offset, startOffset], [bytes(before), bytes(before)]);
  await f.write(turn('First'));
  await f.save();
  assert.deepEqual(words(f), said('First'));
});

test('a line that was only half written at this prompt takes nothing with it', { timeout: 60000 }, async t => {
  const f = await computerAfterPause(t), [question, answer] = old(turn('Unsaved'));
  await f.write([question]);
  const line = JSON.stringify(answer) + '\n';
  await appendFile(f.transcript, line.slice(0, 40));
  await ask(f, began);
  await appendFile(f.transcript, line.slice(40));
  await f.write(turn('First'));
  await f.save();
  assert.deepEqual(words(f), said('First'));
});

test('what was typed during a pause stays unsaved', { timeout: 60000 }, async t => {
  const f = await computerAfterPause(t);
  await setPaused(f.dataDir, true);
  await say(f, 'Private');
  const { startPending, startOffset, offset } = await f.state();
  assert.deepEqual([startPending, startOffset, offset], [undefined, undefined, undefined]);
  await setPaused(f.dataDir, false);
  await say(f, 'After');
  await say(f, 'Next');
  assert.equal(words(f).some(text => text.startsWith('Private')), false);
  assert.deepEqual(words(f).slice(-2), said('Next'));
});

test('a pause between the prompt and the save ends what the prompt recorded', { timeout: 60000 }, async t => {
  for (const exists of [false, true]) {
    const f = await computerAfterPause(t);
    if (exists) await f.write(turn('Unsaved'));
    await ask(f, began);
    await pause(f);
    await f.write(turn('Private'));
    await f.save();
    await say(f, 'Next');
    assert.deepEqual(words(f), said('Next'));
  }
});

test('a pause that comes while a save waits for another one ends it', { timeout: 60000 }, async t => {
  const f = await computerAfterPause(t), path = captureCursorPath(f.dataDir, f.session);
  await say(f, 'First', began);
  await f.write(turn('Private'));
  let saving, position;
  await withFileLock(`${path}.lock`, async () => {
    saving = f.save();
    // It waits here once its own request for the lock stands beside this one.
    const asks = name => name.startsWith(`${basename(path)}.lock.owner-`) && !name.includes(`-${process.pid}-`);
    while (!(await readdir(dirname(path))).some(asks)) await delay(10);
    await pause(f);
    // Another save has already gone on after the pause.
    position = { ...await f.state(), generation: await f.generation(), offset: await f.size() };
    await writeFile(path, JSON.stringify(position), { mode: 0o600 });
  });
  await saving;
  assert.deepEqual(await f.state(), position);
  await say(f, 'Next');
  assert.deepEqual(words(f), said('First', 'Next'));
});

test('only the first prompt records a beginning, and only when nothing else did', { timeout: 60000 }, async t => {
  const f = await computerAfterPause(t);
  let recorded;
  for (let tries = 0; tries < 30 && !recorded?.startPending; tries++) {
    await f.start();
    recorded = await f.state().catch(() => undefined);
  }
  assert.equal(recorded.startPending, true);
  for (let tries = 0; tries < 30 && !(await f.state()).firstPromptAt; tries++) await f.ask();
  const { firstPromptAt, ...rest } = await f.state();
  assert.ok(firstPromptAt);
  assert.deepEqual(rest, recorded);
  await f.ask();
  assert.deepEqual(await f.state(), { firstPromptAt, ...recorded });
});

test('a computer that never paused needs no beginning', { timeout: 60000 }, async t => {
  const f = await computer(t);
  assert.deepEqual(Object.keys(await ask(f)).sort(), ['firstPromptAt', 'hostedAccount']);
  await f.write(turn('First'));
  await f.save();
  assert.deepEqual(words(f), said('First'));
});
