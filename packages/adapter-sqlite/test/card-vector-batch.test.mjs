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
      .replace("return progress;", "observed = structuredClone(progress); checkpoint = progress.partial; return progress;") +
      "\nexport let observed, checkpoint;" };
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
const ids = Array.from({ length: 40 }, (_, i) => String(i + 10));

async function fixture(t, count, { forgotten, onVisit, tickPerPoll } = {}) {
  const cards = ids.slice(0, count);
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
      const body = "Petrel " + id;
      await store.documentCards.put(tx, scope, {
        id, scope, origin: "manual", title: "Bird", body, contentHash: sha256(body), date: null,
        sourceMessage: null, sourceMemories: id === forgotten ? [source] : [], sentences: [], stale: [],
      }, { model: target.model, vector: Float32Array.of(i, 1) });
    }
    return source;
  });
  if (forgotten) await seedFact(store, { ...scope, kind: "identity", origin: "forget", actionId: "forget", memoryId: memory.id });

  let time = 0;
  const visits = [], batches = [];
  // Charge one tick inside visibility, before the helper can accept the input.
  async function load(tx, scope, refs, options) {
    batches.push(refs.map(ref => ref.id));
    const inputs = await store.documentCards.visibilityInputs(tx, scope, refs, options);
    if (tickPerPoll) return inputs;
    for (const ref of refs) {
      if (options.stopped()) break;
      visits.push(ref.id);
      time++;
      await onVisit?.(ref.id);
    }
    return inputs;
  }
  const api = reader.createContextCardVector(backend.port, load, () => tickPerPoll ? ++time : time);
  const read = work => store.uow.run(scope.owner, { readOnly: true }, work);
  const search = (budget, signal) => read(tx => api.cardVector(tx, set, [1, 2], target.model, count, {
    deadlineAtMs: budget === undefined ? undefined : time + budget, signal,
  }));
  const step = budget => read(tx => api.cardVectorsStoredForTarget(tx, set, { target, deadlineAtMs: time + budget }));
  return { search, step, batches, visits, clear: api.clear };
}

function checkPrefix(length) {
  const { after, eligible, embedded, vectors, bytes } = reader.observed;
  assert.equal(after, ids[length - 1] ?? "");
  assert.equal(eligible, length);
  assert.equal(embedded, length);
  assert.deepEqual(vectors.map(row => row.ref.id), ids.slice(0, length));
  assert.equal(bytes, length * 268);
}

test("40 cards take five bounded visibility calls and match an unbounded walk", async t => {
  const { search, batches, clear } = await fixture(t, 40);
  const expected = await search();
  const baseline = reader.observed.vectors;
  clear();
  batches.length = 0;
  const result = await search(100);
  assert.equal(batches.length, 5);
  assert.deepEqual(batches, Array.from({ length: 5 }, (_, i) => ids.slice(i * 8, i * 8 + 8)));
  assert.deepEqual(result.coverage, { eligible: 40, embedded: 40, complete: true });
  assert.deepEqual(result, expected);
  assert.deepEqual(reader.observed.vectors, baseline);
});

test("expiry on the third visit discards the entire second batch", async t => {
  const { search, visits } = await fixture(t, 16);
  const result = await search(11);
  assert.deepEqual(visits, ids.slice(0, 11));
  checkPrefix(8);
  assert.equal(reader.checkpoint, undefined);
  assert.deepEqual(result, { rows: [], coverage: { eligible: 8, embedded: 8, complete: false } });
  await search(100);
  assert.deepEqual(visits.slice(11), ids.slice(8, 16));
});

test("a forgotten source in a discarded batch is checked again on resume", async t => {
  const { search, visits, clear } = await fixture(t, 16, { forgotten: "19" });
  const expected = await search();
  clear();
  visits.length = 0;
  await search(11);
  checkPrefix(8);
  assert.deepEqual(await search(100), expected);
  assert.deepEqual(visits.slice(11), ids.slice(8, 16));
  assert.deepEqual(reader.observed.vectors.map(row => row.ref.id), ids.slice(0, 16).filter(id => id !== "19"));
});

test("one-card budgets halve the batch then advance on every fresh transaction", async t => {
  const { step, batches } = await fixture(t, 8);
  const sizes = [], counts = [];
  let ready = false;
  while (!ready && counts.length < 12) {
    const before = batches.length;
    ready = await step(2);
    sizes.push(batches[before]?.length);
    counts.push(reader.observed.embedded);
  }
  assert.ok(ready && counts.length < 12, `counts: ${counts}`);
  assert.deepEqual(sizes.slice(0, 4), [8, 4, 2, 1]);
  assert.deepEqual(counts, [0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test("completed batches double back to eight without crossing a page", async t => {
  const { search, batches } = await fixture(t, 16);
  await search(3);
  await search(3);
  batches.length = 0;
  await search(100);
  assert.deepEqual(batches.map(batch => batch.length), [2, 4, 2, 8]);
  assert.deepEqual(batches.flat(), ids.slice(0, 16));
});

test("abort in a later batch publishes none of the page", async t => {
  const controller = new AbortController();
  const { search, visits } = await fixture(t, 8, {
    onVisit(id) { if (id === "15") controller.abort(); },
  });
  await search(3);
  visits.length = 0;
  const result = await search(100, controller.signal);
  assert.deepEqual(visits, ids.slice(0, 6));
  assert.deepEqual(result, { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
  checkPrefix(0);
  assert.equal(reader.checkpoint, undefined);
  visits.length = 0;
  await search();
  assert.deepEqual(visits, ids.slice(0, 8));
});

test("a completed batch excludes only the third card with a forgotten source", async t => {
  const { search, batches } = await fixture(t, 8, { forgotten: "12" });
  const result = await search(100);
  assert.deepEqual(batches, [ids.slice(0, 8)]);
  assert.deepEqual(result.coverage, { eligible: 7, embedded: 7, complete: true });
  assert.deepEqual(reader.observed.vectors.map(row => row.ref.id), ["10", "11", "13", "14", "15", "16", "17"]);
});

test("shrinking with no finished card preserves an existing checkpoint by identity", async t => {
  const { search } = await fixture(t, 8);
  await search(3);
  await search(6);
  checkPrefix(4);
  const checkpoint = reader.checkpoint;
  assert.equal(checkpoint.consumed, 4);
  await search(2);
  assert.equal(reader.checkpoint, checkpoint);
  checkPrefix(4);
});

test("fixed poll budgets reach readiness even when the first decode times out", async t => {
  const { step, clear } = await fixture(t, 8, { tickPerPoll: true });
  // The first singleton passes its decode at poll 17. A full walk takes 56 polls.
  // Allow three halvings per card, one call to finish it and a final readiness check.
  const maxCalls = 8 * 4 + 1;
  for (let budget = 18; budget <= 57; budget++) {
    clear();
    let ready = false, embedded = 0, calls = 0;
    while (!ready && calls < maxCalls) {
      ready = await step(budget);
      calls++;
      assert.ok(reader.observed.embedded >= embedded, `budget ${budget}, call ${calls}`);
      embedded = reader.observed.embedded;
    }
    assert.ok(ready, `budget ${budget}: ${embedded} embedded after ${calls} calls`);
    assert.equal(embedded, 8);
    if (budget === 57) assert.equal(calls, 1);
  }
});
