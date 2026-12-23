import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFile, copyFile, readFile, truncate, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { fixture, header, item, jsonl } from './helpers.mjs';
import { virtualHook } from './lock-contention.mjs';
import { workerFromHandoff } from '../hook.mjs';
import { cursorPath } from '../cursor.mjs';
import { clientProjectId } from '../../client/pairing.mjs';
import { setPaused } from '../../client/control-state.mjs';
import { withWriteObserver } from '../../client/private-state.mjs';
import { stateLock } from '../../client/state-lock.mjs';

// One window scans at most 785,408 new bytes. Tool output of 2.4 MB makes four windows.
const output = jsonl({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(60_000) } });
const turn = (n, bulk = 40) => item(`Question ${n}`, n * 2) + output.repeat(bulk) + item(`Answer ${n}`, n * 2 + 1, 'assistant');
const texts = (...numbers) => numbers.flatMap(n => [`Question ${n}`, `Answer ${n}`]);
const cwd = '/synthetic/long-turn';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function session(t) {
  const f = await fixture(t, { text: header(), observed: false });
  const clientOptions = { home: f.home, root: f.root, usesClaude: false, env: {} };
  const enter = async folder => f.observe(await clientProjectId({ ...clientOptions, client: 'codex' }, folder));
  await enter(cwd);
  const handoffs = [], options = { clientOptions, targetId: f.binding.targetId, launch: raw => { handoffs.push(JSON.parse(raw)); } };
  const send = f.transport.capture;
  let onSent = async () => {};
  const transport = { ...f.transport, capture: async (body, context) => {
    const reply = await send(body, context);
    await onSent(body);
    return reply;
  } };
  const saved = cursorPath(f.root, f.binding.targetId, f.binding.sessionId), lock = saved.replace(/\.json$/, '.lock');
  return { ...f, saved, lock, enter, say: (text, path = f.path) => appendFile(path, text), whenSent: work => { onSent = work; },
    // Real hooks run right before the worker takes the cursor for its second window.
    beforeSecondWindow: work => {
      let ready = false;
      onSent = async () => { onSent = async () => {}; ready = true; };
      const { link } = fs;
      const mocked = t.mock.method(fs, 'link', async (from, to) => {
        if (ready && to === lock) { ready = false; await work(); }
        return link(from, to);
      });
      syncBuiltinESMExports();
      t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
    },
    stop: async ({ folder = cwd, path = f.path } = {}) => {
      const result = await virtualHook(t, { hook_event_name: 'Stop', session_id: f.binding.sessionId, cwd: folder,
        transcript_path: path }, options);
      return result.status === 'launched' ? handoffs.pop() : result.status;
    },
    work: (handoff, extra) => workerFromHandoff(handoff, { ...options, guard: f.guard, transport, ...extra }),
    sent: () => f.calls.flatMap(body => body.messages.map(message => message.content)),
    size: async () => (await readFile(f.path)).length };
}

test('every long turn is saved by its own Stop, once and in order', async t => {
  const s = await session(t);
  for (const n of [1, 2, 3]) {
    await s.say(turn(n));
    const result = await s.work(await s.stop());
    assert.equal(result.status, 'idle');
    assert.deepEqual(s.sent(), texts(...[1, 2, 3].slice(0, n)));
    assert.equal((await s.cursor()).offset, await s.size());
  }
  assert.equal(await s.stop(), 'idle', 'nothing is left for a later hook');
});

test('a conversation far behind catches up before the next turn', async t => {
  const s = await session(t), missed = [1, 2, 3, 4, 5, 6];
  for (const n of missed) await s.say(turn(n));
  await s.work(await s.stop());
  assert.deepEqual(s.sent(), texts(...missed));
});

test('text written after the hook waits for the next hook', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const handoff = await s.stop(), end = await s.size();
  await s.say(item('Typed before the worker started', 90));
  s.whenSent(async body => {
    if (body.messages.some(message => message.content === 'Question 1')) await s.say(item('Typed while it ran', 91));
  });
  await s.work(handoff);
  assert.deepEqual(s.sent(), texts(1));
  assert.equal((await s.cursor()).offset, end);
  await s.work(await s.stop());
  assert.deepEqual(s.sent(), [...texts(1), 'Typed before the worker started', 'Typed while it ran']);
});

for (const resumed of [false, true]) test(`a pause${resumed ? ' and resume' : ''} between two windows ends the run`, async t => {
  const s = await session(t);
  await s.say(turn(1));
  const handoff = await s.stop();
  s.beforeSecondWindow(async () => {
    await setPaused(s.root, true);
    if (resumed) await setPaused(s.root, false);
  });
  assert.equal((await s.work(handoff)).status, resumed ? 'superseded' : 'paused');
  assert.deepEqual(s.sent(), ['Question 1']);
  assert.equal((await s.cursor()).generation, handoff.generation, 'only a hook sets the new boundary');
  const left = await s.stateBytes();
  assert.equal((await s.work(handoff)).status, 'paused');
  assert.equal(await s.stateBytes(), left, 'an old worker neither sends nor moves the cursor');
  if (!resumed) await setPaused(s.root, false);
  assert.equal(await s.stop(), 'pause_boundary');
  await s.say(turn(2));
  await s.work(await s.stop());
  assert.deepEqual(s.sent(), ['Question 1', ...texts(2)], 'text from before the resume is never sent');
});

// Requests take 25 s at most and one worker 60 s, so none may start after 35 s.
test('all windows share one deadline and the next hook goes on from there', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const handoff = await s.stop();
  let clock = Date.now();
  s.whenSent(async () => { clock += 36_000; });
  const result = await s.work(handoff, { now: () => clock });
  assert.equal(result.status, 'idle');
  assert.equal(result.state.pending, null, 'nothing is frozen for a request that cannot start');
  assert.deepEqual(s.sent(), ['Question 1']);
  await s.work(await s.stop());
  assert.deepEqual(s.sent(), texts(1));
});

test('no request starts when its time runs out just before it is sent', async t => {
  const s = await session(t);
  await s.say(turn(1));
  let clock = Date.now();
  await s.work(await s.stop(), { now: () => clock, beforeDispatch: () => { clock += 36_000; } });
  assert.deepEqual(s.sent(), []);
  await s.work(await s.stop());
  assert.deepEqual(s.sent(), texts(1));
});

test('no later window starts with less than a full request left for the caller', async t => {
  const s = await session(t), { now } = performance;
  await s.say(turn(1));
  let shift = 0;
  t.mock.method(performance, 'now', () => now.call(performance) + shift);
  s.whenSent(async () => { shift += 10_000; });
  const handoff = await s.stop();
  await s.work(handoff, { deadlineMs: performance.now() + 30_000 });
  assert.deepEqual(s.sent(), ['Question 1']);
  assert.equal((await s.cursor()).offset, handoff.byteEnd);
});

test('a later window has only the time that is left', async t => {
  const s = await session(t), many = Array.from({ length: 30 }, (_, n) => `Step ${n}`);
  await s.say(item('Question 1', 1) + output.repeat(14) + many.map((text, n) => item(text, 10 + n, 'assistant')).join(''));
  const handoff = await s.stop();
  let clock = Date.now();
  s.whenSent(async () => { clock += 20_000; });
  assert.equal((await s.work(handoff, { now: () => clock })).status, 'deadline');
  assert.deepEqual(s.sent(), ['Question 1', ...many.slice(0, 24)], 'the third request would start at 40 s');
  const { used, reservations } = (await s.guard.status()).state;
  assert.deepEqual([used, reservations.length], [2, 0]);
  s.whenSent(async () => {});
  await s.work(await s.stop());
  assert.deepEqual(s.sent(), ['Question 1', ...many]);
});

for (const [kind, at] of [['timeout', 1], ['timeout', 2], ['lost', 2]])
  test(`a failed window keeps its range and stops the run (${kind}, request ${at})`, async t => {
    const s = await session(t);
    await s.say(turn(1));
    const handoff = await s.stop();
    s.fail(kind, at);
    const result = await s.work(handoff);
    assert.equal(result.status, 'timeout');
    assert.equal(s.calls.length, at);
    assert.ok(result.state.pending);
    s.clear();
    await s.say(turn(2));
    await s.work(await s.stop());
    assert.equal(s.calls[at].event_id, s.calls[at - 1].event_id, 'the same request again');
    assert.deepEqual([...s.receiver.values()].flatMap(body => body.messages.map(message => message.content)), texts(1, 2));
  });

test('an accepted request is not sent again when its usage record is busy', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const guard = { ...s.guard, release: async () => { throw new Error('state_busy'); } };
  await assert.rejects(s.work(await s.stop(), { guard }), /state_busy/);
  assert.equal(s.calls.length, 1);
});

test('an aborted worker ends after the window that is done', async t => {
  const s = await session(t), abort = new AbortController();
  await s.say(turn(1));
  const handoff = await s.stop();
  s.whenSent(async () => abort.abort());
  assert.equal((await s.work(handoff, { signal: abort.signal })).status, 'idle');
  assert.deepEqual(s.sent(), ['Question 1']);
});

test('a transcript cut at the saved position ends the run', { timeout: 20_000 }, async t => {
  const s = await session(t);
  await s.say(turn(1));
  const handoff = await s.stop();
  s.whenSent(async () => truncate(s.path, (await s.cursor()).pending.end));
  assert.equal((await s.work(handoff)).status, 'idle');
  assert.deepEqual(s.sent(), ['Question 1']);
  assert.equal((await s.cursor()).observedEnd, await s.size());
});

test('a Stop that sees a shorter transcript also holds for a worker that is running', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const handoff = await s.stop();
  let end;
  s.beforeSecondWindow(async () => {
    await truncate(s.path, (await s.cursor()).offset + output.length);
    assert.equal((await s.stop()).byteEnd, end = await s.size());
    await s.say(item('Typed after the Stop', 90));
  });
  await s.work(handoff);
  assert.deepEqual(s.sent(), ['Question 1']);
  assert.equal((await s.cursor()).offset, end);
});

for (const [late, old] of [[false, 'kept'], [true, 'kept'], [true, 'removed'], [true, 'unreadable']]) {
  test(`a worker${late ? ' that starts late' : ''} leaves the newer transcript of its session alone (old one ${old})`, async t => {
    const s = await session(t), path = `${s.path}.moved`;
    await s.say(turn(1));
    const handoff = await s.stop();
    let next, left;
    const move = async () => {
      await copyFile(s.path, path);
      assert.equal(await s.stop({ path }), 'source_changed');
      await s.say(item('Written in the new file', 90), path);
      next = await s.stop({ path });
      left = await s.stateBytes();
      if (old === 'removed') await unlink(s.path);
      if (old === 'unreadable') await writeFile(s.path, '{}\n');
    };
    if (late) await move(); else s.beforeSecondWindow(move);
    assert.equal((await s.work(handoff)).status, old === 'removed' ? 'source_unavailable' : 'superseded');
    assert.equal(await s.stateBytes(), left);
    await s.work(next);
    assert.deepEqual(s.sent(), [...late ? [] : ['Question 1'], 'Written in the new file']);
  });
}

for (const old of ['kept', 'removed']) test(`a late worker leaves a newer range with the same end alone (old transcript ${old})`, async t => {
  const s = await session(t), path = `${s.path}.moved`;
  await copyFile(s.path, path);
  await s.say(item('Old file', 90));
  const handoff = await s.stop();
  assert.equal(await s.stop({ path }), 'source_changed');
  await s.say(item('New file', 90), path);
  const next = await s.stop({ path }), left = await s.stateBytes();
  assert.equal(next.byteEnd, handoff.byteEnd);
  if (old === 'removed') await unlink(s.path);
  await s.work(handoff);
  assert.equal(await s.stateBytes(), left);
  await s.work(next);
  assert.deepEqual(s.sent(), ['New file']);
});

test('a late worker does not move the session back to its older transcript', async t => {
  const s = await session(t), path = `${s.path}.moved`;
  await s.say(item('Old file', 90));
  const handoff = await s.stop();
  await copyFile(s.path, path);
  assert.equal(await s.stop({ path }), 'source_changed');
  await s.work(handoff);
  await s.say(item('New file', 91), path);
  await s.work(await s.stop({ path }));
  assert.deepEqual(s.sent(), ['New file']);
});

for (const first of ['old', 'new']) test(`a worker from before a shorter transcript reads no further than the last Stop (${first} worker first)`, async t => {
  const s = await session(t), start = await s.size();
  await s.say(turn(1));
  const old = await s.stop();
  await truncate(s.path, start);
  assert.equal(await s.stop(), 'source_changed');
  await s.say(item('Before the Stop', 90));
  const next = await s.stop();
  await s.say(item('After the Stop', 91));
  for (const handoff of first === 'old' ? [old, next] : [next, old]) await s.work(handoff);
  assert.deepEqual(s.sent(), ['Before the Stop']);
  await s.work(await s.stop());
  assert.deepEqual(s.sent(), ['Before the Stop', 'After the Stop']);
});

test('a worker does not bring back a cursor that was removed', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const handoff = await s.stop();
  s.beforeSecondWindow(() => unlink(s.saved));
  assert.equal((await s.work(handoff)).status, 'superseded');
  assert.deepEqual(s.sent(), ['Question 1']);
  assert.equal(await s.cursor(), null);
});

test('a transcript that got shorter lowers the end of its next Stop', async t => {
  const s = await session(t);
  await s.say(turn(1));
  await s.stop();
  await truncate(s.path, (await s.cursor()).pending.end + output.length);
  const handoff = await s.stop(), end = await s.size();
  await s.say(item('Typed after the Stop', 90));
  await s.work(handoff);
  assert.deepEqual(s.sent(), ['Question 1']);
  assert.equal((await s.cursor()).offset, end);
});

test('a worker leaves the end alone that a hook has set', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const first = await s.stop();
  await s.say(turn(2));
  const second = await s.stop(), end = await s.size();
  await s.say(item('Typed after the Stop', 90));
  await s.work(first);
  await s.work(second);
  assert.deepEqual(s.sent(), texts(1, 2));
  assert.equal((await s.cursor()).offset, end);
});

async function holdCursor(s, until = pause(700)) {
  let held; const started = new Promise(resolve => { held = resolve; });
  const released = stateLock(s.lock, async () => { held(); await until; });
  await started;
  return { released };
}

test('a worker waits for a busy cursor instead of giving up its range', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const handoff = await s.stop(), { released } = await holdCursor(s);
  await s.work(handoff);
  await released;
  assert.deepEqual(s.sent(), texts(1));
});

test('a worker stops waiting for a busy cursor when no request can start any more', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const handoff = await s.stop(), { released } = await holdCursor(s), began = Date.now();
  let reads = 0;
  await assert.rejects(s.work(handoff, { now: () => began + (reads++ ? 36_000 : 0) }), /state_busy/);
  await released;
  assert.deepEqual(s.sent(), []);
  await s.work(await s.stop());
  assert.deepEqual(s.sent(), texts(1));
});

test('a worker does not take a cursor that comes free after its time', async t => {
  const s = await session(t);
  await s.say(turn(1));
  let free, clock = Date.now(), reads = 0;
  const handoff = await s.stop(), { released } = await holdCursor(s, new Promise(resolve => { free = resolve; }));
  // The second reading allows one more try. Time runs out while the worker waits for it.
  const now = () => {
    if (++reads === 2) setTimeout(() => { clock += 36_000; free(); }, 10);
    return clock;
  };
  await assert.rejects(s.work(handoff, { now }), /state_busy/);
  await released;
  assert.deepEqual(s.sent(), []);
});

test('a worker whose caller has no time left does not try again', async t => {
  const s = await session(t);
  await s.say(turn(1));
  let reads = 0;
  await assert.rejects(s.work(await s.stop(), { now: () => { reads++; return Date.now(); },
    deadlineMs: performance.now(), requestMs: 100, overallMs: 400 }), /state_busy/);
  assert.ok(reads < 5, `${reads} clock reads`);
});

// The first worker stops beyond the range of the second one, or right at its end.
for (const failed of [false, true]) test(`a worker saves the rest after another worker ${failed ? 'failed' : 'ran out of time'}`, async t => {
  const s = await session(t);
  await s.say(turn(1, failed ? 15 : 40));
  const first = await s.stop();
  await s.say(turn(2));
  const second = await s.stop();
  let clock = Date.now();
  if (failed) s.fail('timeout', 2);
  else s.whenSent(async () => { clock += 18_000; });
  await s.work(first, { now: () => clock });
  const { offset, pending } = await s.cursor();
  assert.deepEqual([offset > second.byteEnd, pending !== null], [!failed, failed]);
  s.whenSent(async () => {});
  assert.equal((await s.work(second)).status, 'idle');
  assert.deepEqual([...new Set(s.sent())], texts(1, 2));
  assert.equal((await s.cursor()).offset, await s.size());
});

test('a worker goes on after a range that another worker finished but did not clear', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const first = await s.stop();
  await s.say(turn(2));
  const second = await s.stop();
  const stopped = withWriteObserver(async ({ path }) => {
    const { offset, pending } = path === s.saved ? await s.cursor() : {};
    if (pending && offset > first.byteEnd && pending.next === pending.batches.length) throw new Error('interrupted');
  }, () => s.work(first));
  await assert.rejects(stopped, /interrupted/);
  assert.equal((await s.cursor()).status, 'excluded', 'the range held only tool output');
  await s.work(second);
  assert.deepEqual(s.sent(), texts(1, 2));
});

test('an older worker repeats a lost request before it reads newer text', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const first = await s.stop(), second = await s.stop();
  s.fail('lost', 2);
  await s.work(first);
  s.clear();
  await s.say(turn(2));
  const third = await s.stop();
  await s.work(second);
  assert.equal(s.calls[2]?.event_id, s.calls[1].event_id, 'the same request again');
  await s.work(third);
  assert.deepEqual([...s.receiver.values()].flatMap(body => body.messages.map(message => message.content)), texts(1, 2));
});

test('a worker leaves a session alone that has moved to another folder', async t => {
  const s = await session(t), other = '/synthetic/other-folder';
  await s.say(turn(1));
  const handoff = await s.stop();
  await s.enter(other);
  const next = await s.stop({ folder: other }), left = await s.stateBytes(), began = Date.now();
  let reads = 0;
  assert.equal((await s.work(handoff, { now: () => began + 1000 * reads++ })).status, 'superseded');
  assert.ok(reads < 5, 'it does not try again and again');
  assert.equal(await s.stateBytes(), left);
  await s.work(next);
  assert.deepEqual(s.sent(), texts(1));
});

test('two workers of one session save every message once', async t => {
  const s = await session(t);
  await s.say(turn(1));
  const first = await s.stop();
  await s.say(turn(2));
  const second = await s.stop();
  s.whenSent(() => pause(300));
  await Promise.all([s.work(first), s.work(second)]);
  assert.deepEqual(s.sent(), texts(1, 2));
  assert.equal((await s.cursor()).offset, await s.size());
});
