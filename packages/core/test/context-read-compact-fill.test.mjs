import assert from "node:assert/strict";
import { test } from "node:test";
import { get_encoding } from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
import { fuseCandidates } from "../src/retrieval/fusion.mjs";
import { fetchForAssembly } from "../src/service/context-read-assembly-evidence.mjs";
import { readContextMethod } from "../src/service/context-read.mjs";
import { createMemoryService } from "../src/service/index.mjs";
import { format, input, readSet } from "./helpers/context-read-compact.mjs";
import { hostedScope as scope, memory, serviceFake } from "./helpers/service-fake.mjs";

const observationText = i => "Telescope observation " + i + ".";
const refOf = ({ id }) => ({ type: "memory", id, namespace: scope.namespace });
const qualify = ({ id, revision }) => ({ type: "memory", scope, id, revision });
const scored = (row, i) => ({ ref: refOf(row), qualified: qualify(row), score: 1 - i / 256 });
const generations = [{ memory: 1 }];
const request = { ...input, semantic: true, budget: { maxTokens: 3000 } };

function fixture(count, { withReceipts = true, text = observationText } = {}) {
  const observations = Array.from({ length: 132 }, (_, i) => memory("observation-" + i, { text: text(i) }));
  const lexical = observations.map(scored);
  const semantic = observations.slice().reverse().map(scored);
  const { calls, storage, deps, hooks } = serviceFake({ rows: observations, recall: true, semantic: true });
  const byId = new Map(observations.map((row, i) => [row.id, { row, i }]));
  const distances = new Map(semantic.map(({ ref, score }) => [ref.id, 1 - score]));
  hooks.vectorDistance = ({ id }) => distances.get(id);
  const depths = [], batches = [];
  Object.assign(storage.capabilities, { contextRead: true, documentCards: true, inspect: true });
  storage.inspect = { identity() {}, item() {}, list() {} };
  storage.contextRead = {
    maintenanceAvailable: true,
    async identity() { return { storeId: "fixture", cursorKey: new Uint8Array(32) }; },
    async observeIndex() {
      return { indexState: "current", ready: true,
        byType: { memory: { eligible: observations.length, indexed: observations.length } },
        maintenance: { available: true, state: "ready", buildState: "ready", reason: null, progress: null } };
    },
    async lexical(_tx, _set, _selection, _query, depth) {
      depths.push(depth);
      return { matched: lexical.length, rows: lexical.slice(0, depth).map(({ qualified: ref, score }) => ({ ref, score })) };
    },
    async snapshotState() { return generations; },
    async evidence(_tx, _set, refs) {
      return refs.map(ref => {
        const { row, i } = byId.get(ref.id);
        return { type: "memory", ref, text: row.text, metadata: { state: "active", reviewState: "none",
          filing: { status: "unfiled" }, kind: row.kind, origin: row.origin, confidence: row.confidence },
        qualification: null, attribution: { status: "unassessed", commitment: "unknown" }, sourceAccess: "available",
        // Dates interleave across the old and new sets after the relevance cutoff.
        receipts: withReceipts ? [{ id: "receipt-" + i, client: "fixture", sessionId: "observations", eventId: String(i),
          role: "user", excerpt: row.text, createdAtMs: i, occurredAtMs: Date.UTC(2026, 0, 1, 0, (i * 17) % 137) }] : [],
        receiptCoverage: { status: "complete", included: Number(withReceipts), omitted: 0 } };
      });
    },
  };
  storage.documentCards = {
    async cardsForMemories(tx, target, ids) {
      assert.ok(tx.options.readOnly);
      assert.deepEqual(target, scope);
      batches.push(ids);
      assert.ok(ids.length <= 64);
      return [];
    },
  };
  const clock = { ...deps.clock, nowMs: () => 100, monotonicMs: () => 0 };
  const counter = { count };
  const service = createMemoryService({ ...deps, clock, contextReadCounter: counter, contextReadFormat: format });
  function reference(actual, limit, readRequest = request) {
    const { rows } = fuseCandidates(lexical, semantic, { preset: "rrf-k60-d64-compact", depth: 64, limit,
      semanticState: "ready", coverageComplete: true });
    const items = rows.map(({ qualified: ref, fusionScore, channels }, i) => ({ ref, fusionScore, channels, rank: i + 1 }));
    const { channels, coverage, trace } = actual.diagnostics.candidates;
    const read = readContextMethod({ storage, clock, counter, format, fetch: fetchForAssembly(storage),
      async find() { return { generations, result: { items, channels, coverage, trace } }; },
    });
    return read(readSet, readRequest);
  }
  return { service, reference, depths, batches, calls };
}

const ids = result => result.diagnostics.items.map(({ ref }) => ref.id);

test("compact uses the 3,000-token budget beyond 64 items at the original channel depths", async t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const count = text => encoding.encode(text, [], []).length;
  const { service, reference, depths, calls } = fixture(count);
  const explicit = { ...request, budget: { ...request.budget, maxItems: 64 } };
  const previous = await service.readContext(readSet, explicit);
  const actual = await service.readContext(readSet, request);
  assert.equal(previous.assembly.items.length, 64);
  assert.ok(actual.assembly.items.length > 64 && actual.assembly.items.length <= 96);
  assert.equal(actual.diagnostics.budget.maxItems, 96);
  assert.equal(actual.diagnostics.budget.used, count(format(actual.assembly)));
  assert.ok(actual.diagnostics.budget.used <= 3000);
  const previousIds = ids(previous), actualIds = ids(actual);
  const previousSet = new Set(previousIds);
  assert.deepEqual(actualIds.filter(id => previousSet.has(id)), previousIds);
  assert.notDeepEqual(actualIds.slice(0, 64), previousIds);

  for (const [result, limit, readRequest] of [[previous, 64, explicit], [actual, 96, request]]) {
    const expected = await reference(result, limit, readRequest);
    assert.deepEqual(result.assembly, expected.assembly);
    assert.deepEqual(result.diagnostics.items, expected.diagnostics.items);
  }
  const { count: candidates, coverage, ranks } = actual.diagnostics.candidates;
  assert.equal(candidates, 96);
  assert.deepEqual(coverage.depths, { lexical: 64, semantic: 64 });
  assert.equal(coverage.omitted.horizon, 32);
  for (const { lexical, semantic } of ranks) {
    assert.ok(lexical !== null || semantic !== null);
    for (const rank of [lexical, semantic]) {
      if (rank !== null) assert.ok(rank >= 1 && rank <= 64);
    }
  }
  assert.ok(depths.length > 0 && depths.every(depth => depth === 64));
  const vectorCalls = calls.filter(([method]) => method === "vector.vector");
  assert.ok(vectorCalls.length > 0 && vectorCalls.every(call => call[4] === 64));
  const fallback = await service.readContext(readSet, { ...request, semantic: false });
  assert.equal(fallback.assembly.items.length, 64);
});

test("explicit compact item limits exclude the fused tail when short bodies could still fit", async t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const count = text => encoding.encode(text, [], []).length;
  // The two channels put observation 31 at fused rank 64 and observation 32 at rank 65.
  const text = i => observationText(i) + " star".repeat(i === 32 ? 0 : i === 31 ? 46 : 23);
  const { service, reference } = fixture(count, { text });
  for (const [maxItems, maxTokens, selected] of [[64, 3000, 63], [24, 1000, 20]]) {
    const readRequest = { ...request, budget: { maxTokens, maxItems } };
    const omitted = await service.readContext(readSet, { ...request, budget: { maxTokens } });
    const actual = await service.readContext(readSet, readRequest);
    const expected = await reference(actual, 64, readRequest);
    assert.equal(expected.assembly.items.length, selected);
    assert.equal(expected.diagnostics.stops.budget, true);
    assert.equal(expected.diagnostics.stops.items, false);
    const { framing, items } = expected.assembly;
    assert.ok(count(format({ framing, items: [...items, { date: items[0].date, body: text(31) }] })) > maxTokens);
    assert.equal(omitted.diagnostics.candidates.count, 96);
    const expectedIds = new Set(ids(expected));
    assert.deepEqual(ids(omitted).filter(id => expectedIds.has(id)), ids(expected));
    assert.deepEqual(ids(omitted).filter(id => !expectedIds.has(id)), ["observation-32"]);
    assert.deepEqual(ids(actual).filter(id => !expectedIds.has(id)), [], `maxItems: ${maxItems}`);
    assert.deepEqual(actual.assembly, expected.assembly);
    assert.deepEqual(actual.diagnostics.items, expected.diagnostics.items);
    assert.equal(actual.diagnostics.candidates.count, 64);
  }
});

test("linked compact looks up the full pack in bounded batches and both formats replay larger snapshots", async t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const { service, batches } = fixture(text => encoding.encode(text, [], []).length, { withReceipts: false });
  const representation = "context-compact-v2";
  const actual = await service.readContext(readSet, { ...request, representation, types: ["memory", "card"] });
  assert.deepEqual(batches.map(batch => batch.length), [64, 32]);
  assert.deepEqual(batches.flat(), ids(actual));
  for (const format of [input.representation, representation]) {
    const result = await service.readContext(readSet, { ...request, representation: format,
      budget: { ...request.budget, maxItems: 72 } });
    assert.equal(result.assembly.items.length, 72);
    assert.ok(result.snapshot, format);
    const replay = await service.fetchEvidence(readSet, { snapshot: result.snapshot, representation: format });
    assert.deepEqual(replay.items.map(({ ref }) => ref.id), ids(result));
  }
});
