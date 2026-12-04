import assert from "node:assert/strict";
import { test } from "node:test";
import { get_encoding } from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
import { compactBlockParts } from "../../../packaging/core-local/wire-tools.mjs";
import { format, input, readSet } from "./helpers/context-read-compact.mjs";
import { fixture, observationText, request } from "./helpers/context-read-compact-fill.mjs";

const ids = result => result.diagnostics.items.map(({ ref }) => ref.id);

test("compact uses the 3,000-token budget beyond 64 items at the original channel depths", async t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const count = text => encoding.encode(text, [], []).length;
  const { service, reference, depths, calls } = fixture({ count, compactBlockParts });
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
  const { service, reference } = fixture({ count, compactBlockParts }, { text });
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
  const { service, batches } = fixture({ count: text => encoding.encode(text, [], []).length, compactBlockParts },
    { withReceipts: false });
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
