// The background card scan works in 250 ms steps, and a card check that is cut off does not count. After a
// forget, one card can take longer than a step, and the scan then started at that card again forever.
// The scan is a model here: a list of cards with the time each check takes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createCardVectorSweep } from '../core-local/card-vector-sweep.mjs';

const target = { model: 'synthetic', dimensions: 2 };

// cards[i] = milliseconds for card i. A step goes on where the last one stopped, like the stored scan.
function harness(cards, { index, missing = 0, onScan = () => {} } = {}) {
  let now = 0, position = 0, state = { after: null, failures: 0, nextAt: 0 };
  const timers = new Set(), steps = [], writes = [];
  const sweep = createCardVectorSweep({
    scope: { owner: 'step-owner', namespace: null }, target,
    cards: { embeddingBacklog: async () => ({ cards: [], next: null }), putEmbedding: async () => {} },
    uow: { run: async (_owner, { readOnly }, run) => run({ readOnly: !!readOnly }) },
    pause: { get: async () => ({ paused: false, cardGeneration: 1 }) },
    authorize: async () => {}, embed: async () => { throw new Error('no request expected'); },
    withState: async (_call, run) => { await run(state, next => { state = next; }); return true; },
    now: () => now, wallTime: () => now, jitter: () => 0, warmQuietMs: 0,
    schedule(run, ms) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    contextRead: {
      snapshotState: async () => [{ card: 1, memory: 2 }],
      observeIndex: async () => index?.(writes.length, now) ?? { ready: true, cardPending: false },
      async prepareLexical(_readSet, _selection, { deadlineAtMs, background }) {
        writes.push({ at: now, ms: deadlineAtMs - now, background });
        now += 75;
        return { progressed: true };
      },
      async cardVector(tx, _readSet, _query, _model, depth, { signal, deadlineAtMs }) {
        assert.equal(tx.readOnly, true, 'the longer time is only for a read');
        assert.equal(depth, 0);
        const step = { at: now, time: deadlineAtMs - now, from: position };
        steps.push(step);
        while (position < cards.length && !signal.aborted) {
          await onScan({ step, position, sweep });
          if (signal.aborted) break;
          now += cards[position];
          if (now >= deadlineAtMs) break;
          position++;
        }
        step.to = position;
        step.spent = now - step.at;
        const complete = position === cards.length && now < deadlineAtMs;
        return { rows: [], coverage: { eligible: position, embedded: position - missing, complete: complete && !missing } };
      },
    },
  });
  return { sweep, steps, writes, now: () => now, position: () => position, restart() { position = 0; },
    // Runs the timers in order until `ms` have passed on the synthetic clock.
    async pass(ms, until = () => false) {
      const end = now + ms;
      for (;;) {
        for (let i = 0; i < 20; i++) await turn();
        if (until()) return;
        const next = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) { now = Math.max(now, end); return; }
        timers.delete(next);
        now = Math.max(now, next.at);
        void next.run();
      }
    } };
}
async function withRun(run, body) {
  try { await body(run); } finally { await run.sweep.close(); }
}
const times = run => run.steps.map(step => step.time);

test('a card that takes longer than a step is passed, and the scan finishes', async () => {
  for (const slow of [251, 440, 916, 3_500, 9_000]) {
    await withRun(harness([20, 20, slow, 20, 20]), async run => {
      await run.pass(120_000, () => run.position() === 5);
      assert.equal(run.position(), 5, slow + ' ms');
      const longest = Math.max(...run.steps.map(step => step.spent));
      assert.ok(longest <= 2 * slow, `one step took ${longest} ms for a card of ${slow} ms`);
    });
  }
});

test('the time doubles only while the scan gets no further, and goes back at once', () => withRun(
  harness([20, 900, ...Array(40).fill(30), 600, 20]), async run => {
    await run.pass(60_000, () => run.position() === 44);
    const list = times(run);
    assert.deepEqual(list.slice(0, 4), [250, 250, 500, 1_000], 'card 2 needs the third doubling');
    assert.equal(list[4], 250, 'back to a normal step');
    assert.deepEqual(list.filter(time => ![250, 500, 1_000].includes(time)), []);
    assert.equal(run.position(), 44);
  }));

test('a scan that gets further in each step keeps the normal step', () => withRun(
  harness(Array(400).fill(40)), async run => {
    await run.pass(120_000, () => run.position() === 400);
    assert.deepEqual([...new Set(times(run))], [250]);
  }));

test('a finished scan stops the work, and the next check starts with a normal step', () => withRun(
  harness([20, 700, 20]), async run => {
    await run.pass(10_000, () => run.position() === 3);
    const steps = run.steps.length;
    await run.pass(14_000);
    assert.equal(run.steps.length, steps, 'nothing runs after the end');
    run.restart();
    run.sweep.afterReply();
    await run.pass(10_000, () => run.position() === 3);
    assert.equal(run.steps[steps].time, 250);
    assert.equal(run.position(), 3);
  }));

test('a scan that ends with vectors missing stops, too', () => withRun(harness([20, 700, 20], { missing: 1 }), async run => {
  await run.pass(10_000, () => run.position() === 3);
  const steps = run.steps.length;
  await run.pass(14_000);
  assert.equal(run.steps.length, steps);
}));

test('a card that no step can finish leaves long pauses, and never gets more than 16 seconds', () => withRun(
  harness([20, 60_000, 20]), async run => {
    // The model cannot cut a check off: each of these steps takes 60 s.
    await run.pass(600_000);
    assert.equal(Math.max(...times(run)), 16_000);
    const before = run.steps.length;
    await run.pass(1_200_000);
    const pauses = run.steps.slice(before).map((step, i, all) => i ? step.at - all[i - 1].at - all[i - 1].spent : Infinity);
    assert.ok(Math.min(...pauses) >= 15_000, 'shortest pause ' + Math.min(...pauses));
    assert.ok(run.steps.length - before <= 1_200_000 / 75_000);
  }));

test('index writes keep their 75 ms while the scan has more time', () => {
  let changed = false;
  return withRun(harness([20, 5_000, 20], {
    // A save arrives while the scan is slow: the index has to be written again.
    index: count => changed && count < 6 ? { ready: false, cardPending: false } : undefined,
  }), async run => {
    await run.pass(60_000, () => times(run).at(-1) >= 2_000);
    assert.ok(times(run).at(-1) >= 2_000);
    changed = true;
    run.sweep.afterReply();
    await run.pass(120_000, () => run.position() === 3);
    assert.equal(run.position(), 3);
    assert.equal(run.writes.length, 6);
    for (const { ms, background } of run.writes) {
      assert.ok(ms <= 75, 'an index write got ' + ms + ' ms');
      assert.equal(background, true);
    }
  });
});

// The real scan does not give way inside a step: a call that arrives then waits for its end, at most 16 seconds.
test('while a call runs, the scan stops at the next step, and that step still has the longer time', () => {
  let call = false, leave;
  return withRun(harness([20, 1_500, ...Array(60).fill(20)], {
    onScan({ step, position, sweep }) {
      if (call && step.time === 2_000 && position === 10) { call = false; leave = sweep.enter(); }
    },
  }), async run => {
    call = true;
    await run.pass(60_000, () => !!leave);
    const step = run.steps.at(-1);
    assert.equal(step.to, 10, 'no card is checked after the call came in');
    const count = run.steps.length;
    await run.pass(30_000);
    assert.equal(run.steps.length, count, 'the scan waits while the call runs');
    leave();
    await run.pass(60_000, () => run.position() === 62);
    assert.equal(run.steps[count].from, 10, 'the scan goes on where it stopped');
    assert.equal(run.steps[count].time, 2_000);
    assert.equal(run.position(), 62);
  });
});

test('closing the window ends a long step', () => {
  let closing;
  return withRun(harness([20, 1_500, ...Array(60).fill(20)], {
    onScan({ step, position, sweep }) { if (step.time === 2_000 && position === 10) closing ??= sweep.close(); },
  }), async run => {
    await run.pass(60_000, () => !!closing);
    await closing;
    assert.equal(run.steps.at(-1).to, 10);
    const count = run.steps.length;
    await run.pass(60_000);
    assert.equal(run.steps.length, count);
  });
});
