import assert from "node:assert/strict";
import test from "node:test";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

test("scans 5,000 visible card vectors of 1,536 dimensions", async t => {
  const count = 5000, dimensions = 1536, model = "model";
  const scope = { owner: "owner", namespace: null };
  const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  const base = { scope, origin: "manual", title: "Notes", body: "A distant headland.", date: null,
    sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  const { path, remove } = scratch();
  let storage;
  try {
    storage = await openSqliteAdapter(path, { capabilities: { contextRead: true, documentCards: true }, now: () => 1 });
    const vector = Float32Array.from({ length: dimensions }, (_, i) => Math.sin(i));
    await storage.uow.run(scope.owner, {}, async tx => {
      for (let i = 0; i < count; i++) {
        const id = String(i + 1).padStart(4, "0");
        vector[i % dimensions] = Math.cos(i);
        await storage.documentCards.put(tx, scope, { ...base, id, contentHash: `hash-${id}` }, { model, vector });
      }
    });
    const query = Float32Array.from({ length: dimensions }, (_, i) => Math.sin(i));
    const search = options => storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.contextRead.cardVector(tx, readSet, query, model, 20, options));
    const measure = () => storage.uow.run(scope.owner, { readOnly: true }, async tx => {
      const started = performance.now();
      const result = await storage.contextRead.cardVector(tx, readSet, query, model, 20, {});
      const elapsed = performance.now() - started;
      assert.deepEqual(result.coverage, { eligible: count, embedded: count, complete: true });
      assert.equal(result.rows.length, 20);
      return elapsed;
    });
    const cold = await measure();
    const warm = [];
    for (let i = 0; i < 30; i++) warm.push(await measure());
    warm.sort((a, b) => a - b);
    const median = (warm[14] + warm[15]) / 2, p95 = warm[Math.ceil(warm.length * 0.95) - 1];
    t.diagnostic(`cardVector-5k median ${median.toFixed(2)} p95 ${p95.toFixed(2)} cold ${cold.toFixed(2)}`);

    const controller = new AbortController();
    queueMicrotask(() => controller.abort());
    const aborted = await search({ signal: controller.signal });
    assert.deepEqual(aborted.rows, []);
    assert.equal(aborted.coverage.complete, false);
  } finally {
    try { await storage?.close(); }
    finally { remove(); }
  }
});
