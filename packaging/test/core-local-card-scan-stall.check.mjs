// The background card scan works in 250 ms slices. After a forget, checking one card can take longer than a
// slice, and the scan would start at that card again forever, with one processor core busy.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createCardVectorSweep } from '../core-local/card-vector-sweep.mjs';

const scope = { owner: 'stall-owner', namespace: null };
const target = { model: 'synthetic', dimensions: 2 };
const late = eligible => ({ eligible, ms: 260 });
const done = eligible => ({ eligible, complete: true, ms: 5 });

// scan(n) answers slice n: the coverage and how long the slice took. work() is the time all steps took.
function harness(scan, { paused = false, card = 1, observe = () => ({ ready: true, cardPending: false }),
  prepare = () => { throw new Error('the index is ready'); } } = {}) {
  let now = 0, slices = 0, work = 0, state = { after: null, failures: 0, nextAt: 0 };
  const timers = new Set();
  const spend = ms => { now += ms; work += ms; };
  const sweep = createCardVectorSweep({
    scope, target,
    cards: { embeddingBacklog: async () => ({ cards: [], next: null }), putEmbedding: async () => {} },
    uow: { run: async (_owner, { readOnly }, run) => run({ readOnly: !!readOnly }) },
    pause: { get: async () => ({ paused, cardGeneration: 1 }) },
    authorize: async () => {}, embed: async () => { throw new Error('no request expected'); },
    withState: async (_call, run) => { await run(state, next => { state = next; }); return true; },
    now: () => now, wallTime: () => now, jitter: () => 0,
    schedule(run, ms) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    contextRead: {
      snapshotState: async () => [{ card, memory: 2 }],
      observeIndex: async () => observe(spend),
      prepareLexical: async () => prepare(spend),
      async cardVector() {
        const { ms, ...coverage } = scan(++slices);
        spend(ms);
        return { rows: [], coverage: { embedded: 0, complete: false, ...coverage } };
      },
    },
  });
  return { sweep, slices: () => slices, work: () => work, now: () => now,
    // Runs the timers in order until `ms` have passed on the synthetic clock.
    async pass(ms, until = () => false) {
      const end = now + ms;
      for (;;) {
        for (let i = 0; i < 20; i++) await turn();
        if (until()) break;
        const next = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) { now = Math.max(now, end); break; }
        timers.delete(next);
        now = Math.max(now, next.at);
        void next.run();
      }
    } };
}
async function share(run, ms) {
  const before = run.work();
  await run.pass(ms);
  return (run.work() - before) / ms;
}
async function withRun(run, body) {
  try { await body(run); } finally { await run.sweep.close(); }
}

test('a scan that never gets past one card uses little time, with and without calls', () => withRun(harness(() => late(0)), async run => {
  await run.pass(120_000);
  assert.ok(run.slices() >= 50 && run.slices() <= 80, 'slices in two minutes: ' + run.slices());
  assert.ok(await share(run, 600_000) < 0.04);
  run.sweep.afterReply();
  assert.ok(await share(run, 600_000) < 0.04);
  for (let i = 0; i < 60; i++) { run.sweep.enter()(); run.sweep.afterReply(); await run.pass(100); }
  assert.ok(await share(run, 60_000) < 0.05, 'calls do not start fast steps again');
}));

test('long steps rest sooner and for longer', async () => {
  for (const ms of [2_000, 5_000]) {
    await withRun(harness(() => ({ eligible: 0, ms })), async run => {
      await run.pass(120_000);
      assert.ok(await share(run, 300_000) < 0.04, ms + ' ms, no call');
      run.sweep.afterReply();
      assert.ok(await share(run, 1_200_000) < 0.04, ms + ' ms, after a call');
    });
  }
});

test('a count that only goes up and down is not progress', () => withRun(harness(n => late([40, 48, 56, 48, 64][n % 5])), async run => {
  await run.pass(120_000);
  assert.ok(await share(run, 600_000) < 0.04);
}));

test('a scan that only just fits into a slice does not start over at full speed', () => withRun(
  harness(n => n % 40 ? late(40) : done(48)), async run => {
    run.sweep.afterReply();
    await run.pass(300_000);
    run.sweep.afterReply();
    assert.ok(await share(run, 1_800_000) < 0.05);
  }));

test('an index check that is too slow to write, and one that fails, use little time', async () => {
  for (const observe of [spend => { spend(90); return { ready: false, cardPending: true }; },
    spend => { spend(50); throw new Error('synthetic read failure'); }]) {
    await withRun(harness(() => done(0), { observe }), async run => {
      await run.pass(120_000);
      assert.equal(run.slices(), 0);
      assert.ok(await share(run, 600_000) < 0.04);
      run.sweep.afterReply();
      assert.ok(await share(run, 600_000) < 0.04);
    });
  }
});

test('an index that is prepared in many small parts is not slowed down', () => {
  let parts = 0;
  return withRun(harness(() => done(8), { observe: spend => { spend(20); return { ready: parts >= 2_000, cardPending: false }; },
    prepare: spend => { spend(40); parts++; return { progressed: true }; } }), async run => {
    await run.pass(9_000_000, () => run.slices() === 1);
    assert.ok(run.now() < 2_000 * 220, 'milliseconds: ' + run.now());
  });
});

test('a slow scan that moves runs to its end without a rest', () => withRun(
  // One card a slice and eight cards a page: the count changes once in eight slices.
  harness(n => n < 4_000 ? late(Math.floor(n / 8) * 8) : done(4_000)), async run => {
    await run.pass(4_000_000, () => run.slices() === 4_000);
    assert.ok(run.now() < 4_000 * 290, 'milliseconds: ' + run.now());
  }));

test('saves that start a scan again do not slow it down, however many there were', async () => {
  for (const [saves, apart] of [[10, 390], [60, 60]]) {
    let at = 0;
    const last = saves * apart + 4_000;
    await withRun(harness(n => {
      at = n <= saves * apart && n % apart === 0 ? 0 : at + 1;
      return at < 4_000 ? late(Math.floor(at / 8) * 8) : done(4_000);
    }), async run => {
      await run.pass(9_000_000, () => at === 4_000);
      assert.equal(run.slices(), last);
      assert.ok(run.now() < last * 290, 'milliseconds: ' + run.now());
    });
  }
});

test('short stalls with time between them do not add up', () => withRun(harness(n => n % 5 ? late(0) : done(0)), async run => {
  // Every scan has four flat slices, and the idle timer starts one a minute. 100 scans have 400.
  let from = run.now(), longest = 0;
  for (let i = 1; i <= 100; i++) {
    await run.pass(200_000, () => run.slices() >= i * 5 - 4);
    from = run.now();
    await run.pass(200_000, () => run.slices() >= i * 5);
    longest = Math.max(longest, run.now() - from);
    run.sweep.afterReply();
  }
  assert.ok(run.slices() >= 500);
  assert.ok(longest < 5_000, 'milliseconds for the longest scan: ' + longest);
}));

test('short stalls on a fast timer do add up', async () => {
  // Each scan costs about a second every 15 seconds: four slices that miss and one that fits; an index check
  // that is slow each time; and six checks that need two steps before a scan that fits.
  const checks = [20, 150, 130, 150, 20, 130];
  let check = 0;
  const ready = ms => spend => { spend(ms()); return { ready: true, cardPending: false }; };
  for (const run of [harness(n => n % 5 ? { eligible: 0, ms: 255 } : { eligible: 8, complete: true, ms: 245 }, { paused: true }),
    harness(() => done(0), { paused: true, card: 0, observe: ready(() => 300) }),
    harness(() => ({ eligible: 8, complete: true, ms: 230 }), { paused: true, observe: ready(() => checks[check++ % 6]) })]) {
    await withRun(run, async () => {
      run.sweep.afterReply();
      await run.pass(120_000);
      assert.ok(await share(run, 900_000) < 0.05);
      assert.ok(await share(run, 1_800_000) < 0.04);
    });
  }
});

test('a finished library that is only checked now and then never rests', () => withRun(harness(() => done(500)), async run => {
  run.sweep.afterReply();
  await run.pass(6 * 3_600_000);
  const slices = run.slices();
  await run.pass(121_000, () => run.slices() >= slices + 2);
  assert.ok(run.slices() >= slices + 2);
}));

test('a scan that can move again returns to full speed', () => {
  let blocked = true, at = 0;
  return withRun(harness(() => blocked ? late(0) : ++at < 2_000 ? late(at) : done(2_000)), async run => {
    await run.pass(300_000);
    blocked = false;
    const from = run.now();
    await run.pass(9_000_000, () => at === 2_000);
    assert.ok(run.now() - from < 2_000 * 290 + 20_000, 'milliseconds: ' + (run.now() - from));
  });
});

test('steps that calls interrupt are not counted', () => {
  let release;
  const run = harness(() => { release = run.sweep.enter(); return late(0); });
  return withRun(run, async () => {
    for (let i = 1; i <= 200; i++) {
      await run.pass(60_000, () => run.slices() === i);
      release();
    }
    assert.ok(run.now() < 200 * 400, 'milliseconds: ' + run.now());
  });
});

test('a step that a sleeping computer stretched rests for at most 11 minutes', () => withRun(
  harness(n => ({ eligible: 0, ms: n === 140 ? 36_000_000 : 260 })), async run => {
    await run.pass(40_000_000, () => run.slices() === 140);
    const from = run.now();
    await run.pass(40_000_000, () => run.slices() === 141);
    assert.ok(run.now() - from < 641_000, 'milliseconds: ' + (run.now() - from));
  }));
