import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Observe the private snapshot without exposing cache state through the adapter.
// Capture before importing the fixture, which also imports the adapter.
const url = new URL("../src/context-read.mjs", import.meta.url).href;
const hook = registerHooks({
  load(specifier, context, next) {
    const loaded = next(specifier, context);
    if (specifier !== url) return loaded;
    const source = Buffer.from(loaded.source).toString();
    assert.ok(source.includes("return progress;"));
    return { ...loaded, source: source
      .replace("return { candidates, visible,", "scans.push({ after, limit, scanned }); return { candidates, visible,")
      .replace("return progress;", "observed = structuredClone(progress); return progress;") +
      "\nexport let observed; export const scans = [];" };
  },
});
const reader = await import(url);
hook.deregister();
const { createSqliteAdapter } = await import("../src/adapter.mjs");
const { openStorage } = await import("../src/schema/open.mjs");
const { scratch, seedFact, sha256 } = await import("./storage-fixtures.mjs");

const scope = { owner: "owner", namespace: null };
const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const target = { model: "fixture", dimensions: 2 };
const ids = Array.from({ length: 16 }, (_, i) => String(i + 10));
const perCall = 2;
const warmup = 2; // The first two deadlines shrink the batch from eight to four to two.
const bound = warmup + Math.ceil(ids.length / perCall);

async function fixture(t, mixed = false, { cards = ids, split = cards.length, onVisit, clock } = {}) {
  const file = scratch();
  const backend = await openStorage(file.path);
  const store = createSqliteAdapter(backend, { now: () => 1, capabilities: { documentCards: true, contextRead: true } });
  t.after(async () => {
    try { await store.close(); } finally { file.remove(); }
  });
  const memory = await store.uow.run(scope.owner, {}, async tx => {
    const source = await store.memories.insert(tx, scope, {
      text: "Wind", textHash: "sha256:" + sha256("wind"), kind: "fact", origin: "explicit", confidence: 1,
      source: { kind: "import", client: null, sessionId: null }, embedding: null,
    }, [], 1);
    for (const [i, id] of cards.entries()) {
      const cardScope = i < split ? scope : { ...scope, namespace: "birds" };
      const body = "Petrel " + id;
      await store.documentCards.put(tx, cardScope, {
        id, scope: cardScope, origin: "manual", title: "Bird", body, contentHash: sha256(body), date: null,
        sourceMessage: null, sourceMemories: mixed && i === 2 ? [source] : [], sentences: [], stale: [],
      }, mixed && i === 5 ? undefined : { model: target.model, vector: Float32Array.of(i, 1) });
    }
    return source;
  });
  if (mixed) await seedFact(store, { ...scope, kind: "identity", origin: "forget", actionId: "forget", memoryId: memory.id });

  let time = 0;
  const visits = [];
  // Charge one tick inside visibility, before the helper can accept the input.
  async function load(tx, scope, refs, options) {
    const inputs = await store.documentCards.visibilityInputs(tx, scope, refs, options);
    for (const ref of refs) {
      if (options.stopped()) break;
      visits.push(ref.id);
      time++;
      await onVisit?.(ref.id);
    }
    return inputs;
  }
  const api = reader.createContextCardVector(backend.port, load, clock ?? (() => time));
  const read = work => store.uow.run(scope.owner, { readOnly: true }, work);
  const step = () => read(tx => api.cardVectorsStoredForTarget(tx, set, { target, deadlineAtMs: time + perCall + 1 }));
  const write = work => store.uow.run(scope.owner, {}, work);
  const readSet = split < cards.length ? { ...set, namespaces: [null, "birds"], accessGenerations: [1, 1] } : set;
  const search = (tx, options = {}) => api.cardVector(tx, readSet, [1, 2], target.model, cards.length, options);
  return { read, write, step, search, visits, clear: api.clear };
}

test("short deadlines grow the snapshot on every call after sizing until ready", async t => {
  const { step } = await fixture(t);
  const counts = [];
  let ready = false;
  while (!ready && counts.length < bound) {
    ready = await step();
    counts.push(reader.observed.embedded);
  }
  t.diagnostic(`ready=${ready} counts=${counts}`);
  assert.ok(ready, "snapshot must be ready within the call bound");
  assert.deepEqual(counts.slice(0, warmup), [0, 0]);
  assert.deepEqual(counts.slice(warmup), Array.from({ length: Math.ceil(ids.length / perCall) },
    (_, i) => Math.min(ids.length, (i + 1) * perCall)));
});

test("an interrupted visibility check resumes on the same card", async t => {
  const { step, visits } = await fixture(t);
  for (let i = 0; i < warmup; i++) await step();
  await step();
  assert.equal(visits.at(-1), ids[perCall]);
  assert.equal(reader.observed.after, ids[perCall - 1], "cursor must exclude the interrupted card");
  visits.length = 0;
  await step();
  assert.equal(visits[0], ids[perCall], "retry the interrupted card first");
});

test("resumed vectors and search match an uninterrupted walk with a forgotten source and missing vector", async t => {
  const { read, step, search, clear } = await fixture(t, true);
  const expected = await read(search);
  const baseline = reader.observed;
  assert.deepEqual(expected.coverage, { eligible: 15, embedded: 14, complete: false });
  assert.deepEqual(baseline.vectors.map(row => row.ref.id), ids.filter((_, i) => i !== 2 && i !== 5));
  clear();
  for (let i = 0; i < bound; i++) {
    assert.equal(await step(), false);
    if (reader.observed.phase === 1) break;
  }
  assert.deepEqual(reader.observed, { ...baseline, batchSize: 4 });
  assert.deepEqual(await read(search), expected);
});

test("interleaved readers publish a shared page only once", async t => {
  const { read, search, visits, clear } = await fixture(t);
  const expected = await read(search);
  const baseline = reader.observed;
  clear();
  visits.length = 0;
  const results = await read(tx => Promise.all([search(tx), search(tx)]));
  assert.equal(visits.filter(id => id === ids[0]).length, 2);
  assert.equal(reader.observed.embedded, ids.length, "shared page must count each vector once");
  assert.deepEqual(reader.observed, baseline);
  assert.deepEqual(results, [expected, expected]);
});

for (const mode of ["snapshot", "streaming"]) {
  test(`${mode} stopped coverage counts only completed SQL pages`, async t => {
    const { read, write, search, visits } = await fixture(t, false, { split: 11 });
    const snapshot = mode === "snapshot";
    const run = snapshot ? read : write;
    // The first namespace spans 8 + 3 rows. The reader finishes 0, 4, 8
    // and 11 cards cumulatively. A writer starts over on each call.
    const counts = [];
    for (const budget of snapshot ? [4, 6, 6, 4] : [4, 6, 10, 13]) {
      const deadlineAtMs = visits.length + budget;
      const { rows, coverage } = await run(tx => search(tx, { deadlineAtMs }));
      assert.deepEqual(rows, []);
      assert.equal(coverage.complete, false);
      counts.push([coverage.eligible, coverage.embedded]);
    }
    assert.deepEqual(counts, [[0, 0], [0, 0], [8, 8], [11, 11]]);
    assert.equal((await run(search)).rows.length, ids.length);
  });
}

test("abort during visibility leaves the page unpublished and retries every card", async t => {
  const controller = new AbortController();
  const cards = ids.slice(0, 3);
  const { read, search, visits } = await fixture(t, false, {
    cards, onVisit(id) { if (id === "11") controller.abort(); },
  });
  const result = await read(tx => search(tx, { signal: controller.signal }));
  const { phase, after, bytes, vectors, eligible, embedded } = reader.observed;
  visits.length = 0;
  const retry = await read(search);
  assert.deepEqual({ phase, after, bytes, vectors, eligible, embedded, visits }, {
    phase: 0, after: "", bytes: 0, vectors: [], eligible: 0, embedded: 0, visits: cards,
  });
  assert.deepEqual(result, { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
  assert.equal(retry.rows.length, cards.length);
});

for (const offset of [1, 2]) {
  test(`a one-tick stop on clock read ${offset} after loading 11 cannot skip visible cards`, async t => {
    const cards = ids.slice(0, 3);
    let remaining = 0;
    const { read, search, visits } = await fixture(t, false, {
      cards, onVisit(id) { if (id === "11") remaining = offset; },
      clock: () => --remaining === 0 ? 1 : 0,
    });
    const stopped = await read(tx => search(tx, { deadlineAtMs: 1 }));
    const partial = reader.observed;
    visits.length = 0;
    const retry = await read(search);
    assert.deepEqual(reader.observed.vectors.map(row => row.ref.id), cards);
    assert.deepEqual(retry.rows.map(row => row.ref.id).sort(), cards);
    assert.deepEqual(visits, cards);
    assert.equal(partial.phase, 0);
    assert.equal(partial.after, "");
    assert.deepEqual(stopped, { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
  });
}

test("a shared page is discarded when a peer clears its checkpoint without moving the cursor", async t => {
  const cards = Array.from({ length: 36 }, (_, i) => String(i + 10));
  const controller = new AbortController();
  const paused = Promise.withResolvers();
  const release = Promise.withResolvers();
  let time = 0, polls = 0, visitsAt18 = 0;
  const { read, search } = await fixture(t, false, {
    cards,
    clock() {
      if (polls && --polls === 0) time = 1;
      return time;
    },
    onVisit(id) {
      // Eight lookups, one batch check, eight decode checks and seven
      // between-card checks before the publication poll.
      if (id === "17") polls = 25;
      if (id === "18" && ++visitsAt18 === 1) {
        paused.resolve();
        return release.promise;
      }
      if (id === "18") time = 2;
      if (id === "42") controller.abort();
    },
  });

  await read(async tx => {
    const first = await search(tx, { deadlineAtMs: 1 });
    assert.deepEqual(first.coverage, { eligible: 0, embedded: 0, complete: false });
    assert.equal(reader.observed.after, "17");
    assert.equal(reader.observed.partial.consumed, 8);

    const a = search(tx, { signal: controller.signal });
    await paused.promise;
    assert.deepEqual(reader.scans.at(-1), { after: "17", limit: 24, scanned: 24 });
    const b = await search(tx, { deadlineAtMs: 2 });
    const stopped = { rows: [], coverage: { eligible: 8, embedded: 8, complete: false } };
    assert.deepEqual(b, stopped);
    const checkpoint = reader.observed;
    assert.equal(checkpoint.after, "17");
    assert.equal(checkpoint.partial?.consumed ?? 0, 0);
    assert.deepEqual(checkpoint.vectors.map(row => row.ref.id), cards.slice(0, 8));

    release.resolve();
    const aborted = await a;
    assert.ok(controller.signal.aborted);
    assert.deepEqual(aborted, stopped);
    assert.deepEqual(reader.observed, checkpoint);

    const before = reader.scans.length;
    const retry = await search(tx);
    assert.deepEqual(reader.scans.slice(before), [{ after: "17", limit: 32, scanned: 28 }]);
    assert.equal(reader.observed.phase, 1);
    assert.deepEqual(retry.coverage, { eligible: 36, embedded: 36, complete: true });
    assert.deepEqual(retry.rows.map(row => row.ref.id).sort(), cards);
  });
});

test("a peer stopping before its first verdict preserves a completed page", async t => {
  const paused = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { read, search, visits } = await fixture(t, false, {
    onVisit(id) {
      if (id === "10" && visits.length === 1) {
        paused.resolve();
        return release.promise;
      }
    },
  });

  await read(async tx => {
    const a = search(tx, { deadlineAtMs: 10 });
    await paused.promise;
    const b = await search(tx, { deadlineAtMs: 2 });
    assert.deepEqual(visits, ["10", "10"]);
    assert.deepEqual(b, { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
    assert.equal(reader.observed.after, "");
    assert.equal(reader.observed.partial?.consumed ?? 0, 0);

    release.resolve();
    assert.deepEqual(await a, { rows: [], coverage: { eligible: 8, embedded: 8, complete: false } });
    assert.deepEqual(visits, ["10", "10", ...ids.slice(1, 9)]);
    assert.equal(reader.observed.after, "17");
    const retry = await search(tx);
    assert.deepEqual(retry.coverage, { eligible: 16, embedded: 16, complete: true });
    assert.deepEqual(retry.rows.map(row => row.ref.id).sort(), ids);
  });
});

test("repeated peers stopping before their first verdict allow a single scan", async t => {
  const { read, search, visits } = await fixture(t);
  await read(async tx => {
    const before = reader.scans.length;
    const cap = 64;
    let done = false, peers = 0;
    const a = search(tx, { signal: new AbortController().signal }).finally(() => { done = true; });
    while (!done && peers < cap) {
      const b = await search(tx, { deadlineAtMs: visits.length + 1 });
      peers++;
      // A can publish the whole batch before its search promise settles.
      if (b.coverage.complete) assert.deepEqual(b, await a);
      else if (!done) assert.deepEqual(b, { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
    }
    const result = await a;
    assert.ok(peers > 1 && peers < cap, `peer calls: ${peers}`);
    assert.deepEqual(reader.scans.slice(before).filter(scan => scan.limit === 32),
      [{ after: "", limit: 32, scanned: 16 }]);
    assert.deepEqual(result.coverage, { eligible: 16, embedded: 16, complete: true });
    assert.deepEqual(result.rows.map(row => row.ref.id).sort(), ids);
  });
});
