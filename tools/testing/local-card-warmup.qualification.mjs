import assert from 'node:assert/strict';

// The recorded trace also lets a shallow checkout verify the behavior.
export function assertCardWarmupBaseline({ actions, requests }) {
  assert.deepEqual(actions, [
    'lexical:current:memory,card',
    'lexical:current:memory',
    'lexical:current:card',
    'lexical:history:memory,card',
    'lexical:history:memory',
    'lexical:history:card',
    'vector:0',
    'backlog:page',
    'backlog:current',
    'store-vector',
    'vector:0',
  ]);
  assert.equal(requests.length, 1);
}

export async function compareCardWarmup(run, open, database, copy) {
  const reference = process.env.WARMUP_BASELINE;
  const before = reference && await run((await import(reference)).openLocalService, copy(database));
  const after = await run(open, database);
  if (before) assert.deepEqual(after, before);
  assertCardWarmupBaseline(after);
}
