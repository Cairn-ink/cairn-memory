import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';

export const ownerPauseTables = ['cairn_pause'];
export const joinedPauseTables = ['cairn_pause', 'cairn_document_card_generations'];

const normalizeSQL = sql => sql.replace(/\s+/gu, ' ').trim();
const ownerPauseSQL = 'SELECT paused, generation FROM cairn_pause WHERE owner_id = ?';
const joinedPauseSQL = normalizeSQL(`SELECT p.paused, p.generation, c.generation AS card_generation
  FROM (SELECT ? AS owner_id, ? AS namespace_key) AS scope
  LEFT JOIN cairn_pause p ON p.owner_id = scope.owner_id
  LEFT JOIN cairn_document_card_generations c ON (c.owner_id, c.namespace_key) =
    (scope.owner_id, scope.namespace_key)`);

// Install before any SQLite work so cached reader methods use this recorder too.
export function installPauseReadRecorder(mock) {
  let reads;
  const get = StatementSync.prototype.get;
  mock.method(StatementSync.prototype, 'get', function (...args) {
    if (reads && /\bcairn_pause\b/iu.test(this.sourceSQL)) {
      const sql = normalizeSQL(this.sourceSQL);
      if (sql === ownerPauseSQL) reads.push([...ownerPauseTables]);
      else if (sql === joinedPauseSQL) reads.push([...joinedPauseTables]);
      // Keep unexpected SQL in the trace so the ordered assertions print it.
      else reads.push(`Unexpected pause SQL: ${sql}`);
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
export function assertCardWarmupBaseline({ beforeTick, afterTick, actions, requests },
  currentTypes = ['memory', 'memory,card', 'card']) {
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
    ...['current', 'history'].flatMap(intent => (intent === 'current' ? currentTypes : ['memory,card', 'memory', 'card']).flatMap(types => {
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
  if (before) {
    assertCardWarmupBaseline(before, ['memory,card', 'memory', 'card']);
    assert.deepEqual(before.firstPauseReads, baseFirstPauseReads);
    assert.deepEqual(before.nextPauseReads, [owner]);
    assert.deepEqual(after.requests, before.requests);
  }
  assertCardWarmupBaseline(after);
}
