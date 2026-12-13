import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { findCandidatesMethod } from "../../core/src/service/context-read-find.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "reader", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [0] };
const source = { kind: "mcp", client: null, sessionId: null };
const target = { model: "model", dimensions: 2 };

function insert(store, text) {
  return store.uow.run(scope.owner, {}, tx => store.memories.insert(tx, scope, {
    text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit", confidence: 1,
    source, embedding: { model: target.model, vector: [1, 0] },
  }, [], 1));
}

async function fixture(t, cost = 250, mixed = false) {
  const file = scratch();
  const backend = await openStorage(file.path);
  const writer = createSqliteAdapter(backend, { capabilities: { documentCards: mixed } });
  let store;
  t.after(async () => {
    try { await (store ?? writer).close(); }
    finally { file.remove(); }
  });
  const first = await insert(writer, "orchard");
  const second = await insert(writer, "harbour");
  if (mixed) {
    const body = "ocean";
    await writer.uow.run(scope.owner, {}, tx => writer.documentCards.put(tx, scope, {
      id: "card", scope, origin: "manual", title: body, body, contentHash: sha256(body), date: null,
      sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
    }, { model: target.model, vector: Float32Array.of(1, 0) }));
  }
  let time = 0;
  const monotonicMs = () => time;
  const rows = [];
  // Hold only the scheduled warm-up. Query timers still use their normal signals.
  const warmup = t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  store = createSqliteAdapter({
    ...backend,
    // Model an external commit. Only the database epoch tells the reader it changed.
    watchVectorChanges() {},
    port(tx, owner, options, work) {
      return backend.port(tx, owner, options, db => work({ ...db, prepare(sql) {
        const statement = db.prepare(sql);
        if (!sql.startsWith("SELECT owner_id, namespace_key, id, revision,")) return statement;
        return { *iterate(...args) {
          for (const row of statement.iterate(...args)) {
            rows.push(row.id);
            time += cost;
            yield row;
          }
        } };
      } }));
    },
  }, { monotonicMs, capabilities: { contextRead: true, semanticRetrieval: true, documentCards: mixed } });
  warmup.mock.restore();
  const clock = assemblyClock(monotonicMs);
  const { findCandidates } = findCandidatesMethod({ storage: store, clock, memoryQueryTarget: target,
    cardQueryTarget: mixed ? target : undefined,
    embedQuery: { async embedQuery() { return { model: target.model, vector: Float32Array.of(1, 0) }; } } });
  const types = mixed ? ["memory", "card"] : ["memory"];
  const find = (query, deadlineMs = 5000) => findCandidates(readSet, { query, types, intent: "current", deadlineMs });
  return { writer, first, second, clock, rows, find, accelerate() { cost = 0; } };
}

function partial(result) {
  assert.equal(result.coverage.status, "partial");
  assert.deepEqual(result.channels.semantic, { state: "timeout", causes: ["timeout"] });
}

test("a cold timeout preserves lexical hits", async t => {
  const f = await fixture(t);
  const result = await f.find("orchard");
  assert.deepEqual(result.items.map(item => item.ref.id), [f.first.id]);
  partial(result);
});

test("a cold vector-only miss reports the semantic timeout", async t => {
  const f = await fixture(t);
  const result = await f.find("seabird");
  assert.deepEqual(result.items, []);
  partial(result);
});

test("a qualifying card cannot hide a memory timeout or spend a second allowance", async t => {
  const f = await fixture(t, 100, true);
  // Half the deadline for embedding, then one third of that for filling.
  const result = await f.find("seabird", 600);
  assert.equal(f.rows.length, 1);
  assert.equal(result.coverage.byType.card.embedded, 1);
  assert.equal(result.coverage.status, "partial");
  assert.deepEqual(result.channels.semantic, { state: "ready", causes: ["timeout"] });
});

test("separate reads continue at the next row and finish vector-only search", async t => {
  const f = await fixture(t);
  await f.find("seabird");
  assert.equal(f.rows.length, 1);
  f.accelerate();
  const result = await f.find("seabird");
  assert.deepEqual(f.rows, [f.first.id, f.second.id].sort());
  assert.equal(result.coverage.status, "complete");
  assert.equal(result.coverage.byType.memory.embedded, 2);
  assert.ok(result.items.some(item => item.ref.id === f.first.id));
});

test("warm reads keep results and diagnostics without another fill", async t => {
  const f = await fixture(t, 0);
  await f.find("seabird");
  const warm = await f.find("seabird");
  assert.equal(warm.coverage.status, "complete");
  assert.deepEqual(warm.channels.semantic, { state: "ready", causes: [] });
  assert.equal(warm.items.length, 2);
  assert.deepEqual(await f.find("seabird"), warm);
  assert.equal(f.rows.length, 2);
});

for (const change of ["forget", "mask", "insert"]) {
  test(`an intervening ${change} invalidates the unfinished snapshot`, async t => {
    const f = await fixture(t);
    await f.find("seabird");
    assert.equal(f.rows.length, 1);
    const expected = [f.second.id];
    if (change === "forget") {
      const service = createMemoryService({ storage: f.writer, clock: f.clock, config: {}, embedder: null,
        gate: { assertOpen() {} }, tokens: { countTokens: () => 1 } });
      assert.equal((await service.forget(scope, f.first.id, source)).status, "forgotten");
    } else if (change === "mask") {
      await seedFact(f.writer, { ...scope, kind: "identity", origin: "forget", actionId: "hide", memoryId: f.first.id });
    } else {
      expected.push(f.first.id, (await insert(f.writer, "meadow")).id);
    }
    f.accelerate();
    const result = await f.find("seabird");
    assert.deepEqual(result.items.map(item => item.ref.id).sort(), expected.sort());
    assert.equal(result.coverage.byType.memory.embedded, expected.length);
  });
}
