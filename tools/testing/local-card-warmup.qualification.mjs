import assert from 'node:assert/strict';

// The recorded trace also lets a shallow checkout verify the behavior.
export function assertCardWarmupBaseline({ beforeTick, afterTick, actions, requests }) {
  assert.deepEqual(beforeTick, { actions: [], delays: [5, 25] });
  const firstTick = [
    'sweep-state',
    'pause',
    'backlog:page',
    'pause',
    'backlog:current',
    'pause',
    'pause',
    'store-vector',
    'snapshot:card',
    ...['current', 'history'].flatMap(intent => ['memory,card', 'memory', 'card'].flatMap(types => {
      const selection = intent + ':' + types;
      return ['observe:' + selection, 'lexical:' + selection, 'observe:' + selection];
    })),
    'vector:0',
  ];
  assert.deepEqual(afterTick, { actions: firstTick, delays: [15_000],
    scheduled: [0, 1_000, 25, 2_000, 1_500, 15_000] });
  assert.deepEqual(actions, firstTick);
  assert.equal(requests.length, 1);
}

export async function compareCardWarmup(run, open, database, copy) {
  const reference = process.env.WARMUP_BASELINE;
  const entry = reference && import.meta.resolve(reference);
  const before = entry && await run((await import(entry)).openLocalService, copy(database),
    (await import(new URL('./local-provider.mjs', entry))).localClock);
  const after = await run(open, database);
  if (before) assert.deepEqual(after, before);
  assertCardWarmupBaseline(after);
}
