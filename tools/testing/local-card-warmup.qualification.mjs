import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';

export const ownerPauseTables = ['cairn_pause'];
export const joinedPauseTables = ['cairn_pause', 'cairn_document_card_generations'];

// Install before any SQLite work so cached reader methods use this recorder too.
export function installPauseReadRecorder(mock) {
  let reads;
  const get = StatementSync.prototype.get;
  mock.method(StatementSync.prototype, 'get', function (...args) {
    if (reads) {
      const tables = Array.from(this.sourceSQL.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/giu), match => match[1]);
      if (tables.includes('cairn_pause')) reads.push(tables);
    }
    return get.apply(this, args);
  });
  return trace => {
    assert.equal(reads, undefined);
    reads = trace;
    return () => { reads = undefined; };
  };
}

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
  const { firstPauseReads, nextPauseReads, ...after } = await run(open, database);
  const owner = ownerPauseTables;
  const baseFirstPauseReads = [owner, owner, owner, owner];
  // When the vector tick wins the race with warm-up, its first pause read
  // also checks the card generation. Subsequent reads use only the owner row.
  assert.deepEqual(firstPauseReads, [joinedPauseTables, owner, owner, owner]);
  assert.deepEqual(nextPauseReads, [owner]);
  if (before) assert.deepEqual({ ...after, firstPauseReads: baseFirstPauseReads, nextPauseReads: [owner] }, before);
  assertCardWarmupBaseline(after);
}
