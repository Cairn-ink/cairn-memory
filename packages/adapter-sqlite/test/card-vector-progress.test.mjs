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
    return { ...loaded, source: source.replace("return progress;", "observed = structuredClone(progress); return progress;") +
      "\nexport let observed;" };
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
const perCall = 3;
const bound = Math.ceil(ids.length / perCall) + 1;

async function fixture(t, mixed = false) {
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
    for (const [i, id] of ids.entries()) {
      const body = "Petrel " + id;
      await store.documentCards.put(tx, scope, {
        id, scope, origin: "manual", title: "Bird", body, contentHash: sha256(body), date: null,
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
    }
    return inputs;
  }
  const api = reader.createContextCardVector(backend.port, load, () => time);
  const read = work => store.uow.run(scope.owner, { readOnly: true }, work);
  const step = () => read(tx => api.cardVectorsStoredForTarget(tx, set, { target, deadlineAtMs: time + perCall + 1 }));
  const search = (tx, options = {}) => api.cardVector(tx, set, [1, 2], target.model, ids.length, options);
  return { read, step, search, visits, clear: api.clear };
}

test("short deadlines grow the snapshot on every call until ready", async t => {
  const { step } = await fixture(t);
  const counts = [];
  let ready = false;
  while (!ready && counts.length < bound) {
    ready = await step();
    counts.push(reader.observed.embedded);
  }
  t.diagnostic(`ready=${ready} counts=${counts}`);
  assert.ok(ready, "snapshot must be ready within the call bound");
  assert.deepEqual(counts, Array.from({ length: Math.ceil(ids.length / perCall) },
    (_, i) => Math.min(ids.length, (i + 1) * perCall)));
});

test("an interrupted visibility check resumes on the same card", async t => {
  const { step, visits } = await fixture(t);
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
  assert.deepEqual(reader.observed, baseline);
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
