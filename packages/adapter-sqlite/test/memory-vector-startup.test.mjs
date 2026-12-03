import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createSqliteAdapter, openSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [0] };
const target = { model: "model", dimensions: 2 };
const query = Float32Array.of(1, 0);
const complete = { target, depth: 12, deadlineAtMs: 300 };

async function seed(path) {
  const store = await openSqliteAdapter(path);
  try {
    return await store.uow.run(scope.owner, {}, async tx => {
      async function insert(text, vector) {
        return store.memories.insert(tx, scope, { text, textHash: "sha256:" + sha256(text),
          kind: "fact", origin: "explicit", confidence: 1, source: { kind: "import", client: null, sessionId: null },
          embedding: { model: target.model, vector } }, [], 1);
      }
      return [await insert("first memory", [1, 0]), await insert("second memory", [0, 1])];
    });
  } finally { await store.close(); }
}

const probe = (store, tx) => store.contextRead.memoryVectorsStoredForTarget(tx, readSet, complete);
const vector = (store, tx) => store.vector.vector(tx, readSet, query, target.model, 12);
const read = (store, work) => store.uow.run(scope.owner, { readOnly: true }, work);
const flags = { capabilities: { contextRead: true, semanticRetrieval: true } };

test("a second connection invalidates the generation built by the first read", async () => {
  const file = scratch();
  let store;
  try {
    const [forgotten, kept] = await seed(file.path);
    store = await openSqliteAdapter(file.path, { ...flags, monotonicMs: () => 0 });
    await read(store, async tx => {
      assert.equal(await probe(store, tx), true);
      assert.deepEqual((await vector(store, tx)).rows.map(({ ref }) => ref.id), [forgotten.id, kept.id]);
      const external = new DatabaseSync(file.path);
      try {
        assert.equal(external.prepare("DELETE FROM cairn_memories WHERE owner_id = ? AND id = ?")
          .run(scope.owner, forgotten.id).changes, 1);
      } finally { external.close(); }
    });
    assert.deepEqual(await read(store, tx => vector(store, tx)),
      { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
    let current;
    for (let i = 0; i < 50; i++) {
      current = await read(store, tx => vector(store, tx));
      if (current.coverage.complete) break;
      await delay(10);
    }
    assert.deepEqual(current.coverage, { eligible: 1, embedded: 1, complete: true });
    assert.deepEqual(current.rows.map(({ ref }) => ref.id), [kept.id]);
  } finally {
    try { await store?.close(); }
    finally { file.remove(); }
  }
});

test("a startup fill that reaches its share of the deadline leaves the probe unavailable", async () => {
  const file = scratch();
  let store;
  try {
    await seed(file.path);
    const backend = await openStorage(file.path);
    let time = 0, rows = 0;
    store = createSqliteAdapter({ ...backend, port(tx, owner, options, work) {
      return backend.port(tx, owner, options, db => work({
        ...db,
        prepare(sql) {
          const statement = db.prepare(sql);
          if (!sql.startsWith("SELECT owner_id, namespace_key, id, revision,")) return statement;
          return { *iterate(...args) {
            for (const row of statement.iterate(...args)) {
              rows++;
              time += 100;
              yield row;
            }
          } };
        },
      }));
    } }, { ...flags, monotonicMs: () => time });
    await read(store, async tx => {
      assert.equal(await probe(store, tx), false);
      assert.equal(rows, 1);
      assert.equal((await vector(store, tx)).coverage.complete, false);
      assert.equal(await probe(store, tx), false);
      assert.equal(rows, 1, "subsequent cold reads leave progress to the background builder");
    });
  } finally {
    try { await store?.close(); }
    finally { file.remove(); }
  }
});
