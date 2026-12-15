import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { findCandidatesMethod } from "../../core/src/service/context-read-find.mjs";
import { readContextMethod } from "../../core/src/service/context-read.mjs";
import { fetchForAssembly } from "../../core/src/service/context-read-assembly-evidence.mjs";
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

async function fixture(t, cost = 250, mixed = false, watched = false) {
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
  const builder = new AbortController();
  const warmup = t.mock.method(AbortSignal, "timeout", () => builder.signal);
  store = createSqliteAdapter({
    ...backend,
    // Model an external commit. Only the database epoch tells the reader it changed.
    ...(!watched && { watchVectorChanges() {} }),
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
  return { store, builder, writer, first, second, clock, rows, find, accelerate() { cost = 0; } };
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

const mixedInput = { query: "seabird", types: ["memory", "card"], intent: "current", deadlineMs: 5000 };
const ids = items => items.map(item => item.ref.id).sort();

async function replacement(t) {
  const f = await fixture(t, 0, true, true);
  const memories = [f.first.id, f.second.id];
  for (let i = 2; i < 16; i++) memories.push((await insert(f.store, "orchard " + i)).id);
  assert.equal((await f.find("seabird")).coverage.byType.memory.embedded, 16);
  memories.push((await insert(f.store, "orchard final")).id);
  return { ...f, memories: memories.sort() };
}

function mixedMethods(f, embedQuery) {
  return findCandidatesMethod({ storage: f.store, clock: f.clock, memoryQueryTarget: target,
    cardQueryTarget: target, embedQuery: { embedQuery } });
}

function ready(result) {
  assert.equal(result.coverage.status, "complete");
  assert.equal(result.coverage.byType.memory.embedded, 17);
  assert.deepEqual(result.channels.semantic, { state: "ready", causes: [] });
}

for (const path of ["find", "assembly find", "context"]) {
  test(`mixed ${path} uses a replacement completed during embedding`, async t => {
    const f = await replacement(t);
    const { store, clock, memories } = f;
    const probe = () => store.uow.run(scope.owner, { readOnly: true }, tx =>
      store.contextRead.memoryVectorsStoredForTarget(tx, readSet, { target, depth: 24 }));
    assert.equal(await probe(), false);
    let built = false;
    const methods = mixedMethods(f, async () => {
      f.builder.abort();
      // The queued read runs after the builder's transaction.
      built = await probe();
      return { model: target.model, vector: Float32Array.of(1, 0) };
    });
    const expected = [...memories, "card"].sort();
    if (path === "find") {
      const vector = t.mock.method(store.vector, "vector");
      const result = await methods.findCandidates(readSet, { ...mixedInput, limit: 24 });
      assert.ok(built);
      assert.equal(vector.mock.callCount(), 1);
      assert.deepEqual(ids((await vector.mock.calls[0].result).rows), memories);
      // Public find fuses only twelve hits per channel. The card wins the type tie.
      assert.deepEqual(ids(result.items), [...memories.slice(0, 11), "card"].sort());
      ready(result);
    } else if (path === "assembly find") {
      const { result } = await methods.findForAssembly(readSet, mixedInput, {}, {}, false, 24);
      assert.ok(built);
      assert.deepEqual(ids(result.items), expected);
      ready(result);
    } else {
      const read = readContextMethod({ storage: store, clock, find: methods.findForAssembly,
        startEmbedding: methods.startAssemblyEmbedding, fetch: fetchForAssembly(store),
        counter: { count: fixtureCount }, format: formatAssembly });
      const result = await read(readSet, { ...mixedInput, raw: false });
      assert.ok(built);
      assert.deepEqual(ids(result.assembly.items), expected);
      ready(result.diagnostics.candidates);
    }
  });
}

test("held replacement preserves warm items and diagnostics", async t => {
  const f = await replacement(t);
  const result = await f.find("seabird");
  const expected = {
    version: "context-read-v1",
    items: [{ ref: { type: "card", scope, id: "card", revision: 1, bodyRevision: 1 },
      rank: 1, fusionScore: 0.009836065573770493, channels: { lexical: null, semantic: { rank: 1, rawScore: 1 } } }],
    channels: { lexical: { state: "ready", causes: [] }, semantic: { state: "ready", causes: [] } },
    coverage: {
      status: "complete",
      byType: {
        memory: { eligible: 17, indexed: 17, embedded: null, scanned: 0, embeddedFraction: null, scannedFraction: 0 },
        card: { eligible: 1, indexed: 1, embedded: 1, scanned: 1, embeddedFraction: 1, scannedFraction: 1 },
      },
      freshness: "current",
      maintenance: { available: true, state: "ready", buildState: "ready", reason: null,
        progress: { phase: 1, checkpoint: 2, sequence: 2, baseSequence: 1 } },
      depths: { lexical: 24, semantic: 1 }, omitted: { lexical: 0, semantic: 0, horizon: 0 },
      stops: { deadline: false, budget: false },
    },
    trace: {
      requested: "hybrid", effective: "hybrid", family: "local", preset: "rrf-k60-d12", embedder: "model",
      tokenizer: "hr1-t1-v1", representation: "candidate-text-v1",
      timings: { maintenanceMs: 0, lexicalMs: 0, semanticPreflightMs: 0, embeddingMs: 0, fusionMs: 0 },
      maintenance: { canonicalRows: 18, sidecarRows: 17, textRows: 17, textUnits: 159, transformed: 17, removed: 0 },
      cardWeights: [0.3, 0.6], cardWeightsRule: "max-v1",
    },
    nextCursor: null,
  };
  assert.equal(JSON.stringify(result), JSON.stringify(expected));
});

test("a ready startup cache supersedes the preflight timeout", async t => {
  const f = await fixture(t, 250, true);
  const methods = mixedMethods(f, async () => {
    f.accelerate();
    f.builder.abort();
    await f.store.uow.run(scope.owner, { readOnly: true }, () => {});
    return { model: target.model, vector: Float32Array.of(1, 0) };
  });
  const result = await methods.findCandidates(readSet, mixedInput);
  assert.deepEqual(ids(result.items), [f.first.id, f.second.id, "card"].sort());
  assert.equal(result.coverage.status, "complete");
  assert.deepEqual(result.channels.semantic, { state: "ready", causes: [] });
});

test("a startup timeout preserves independent model unavailability", async t => {
  const f = await fixture(t, 250, true);
  let called = false;
  const methods = mixedMethods(f, async () => {
    called = true;
    throw new Error("unavailable");
  });
  const result = await methods.findCandidates(readSet, mixedInput);
  assert.ok(called);
  assert.equal(result.coverage.status, "partial");
  assert.deepEqual(result.channels.semantic.causes, ["unavailable", "timeout"]);
});
