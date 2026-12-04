import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { get_encoding } from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
import { compactBlockParts, formatBlock } from "../../../packaging/core-local/wire-tools.mjs";
import { format as byteFormat, readSet, tokenCount } from "./helpers/context-read-compact.mjs";
import { fixture, observationText, request } from "./helpers/context-read-compact-fill.mjs";

const serviceUrl = new URL("../src/service/index.mjs?frozen-walk", import.meta.url).href;
const referenceUrl = new URL("../src/service/context-read.mjs?frozen-walk", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === serviceUrl && specifier === "./context-read.mjs") {
      return next(referenceUrl, context);
    }
    if (context.parentURL === referenceUrl && specifier === "./context-read-pack.mjs") {
      return next(new URL("./helpers/context-read-pack-reference.mjs", import.meta.url).href, context);
    }
    return next(specifier, context);
  },
});
const { createMemoryService: referenceService } = await import(serviceUrl).finally(() => hook.deregister());

const compactRepresentations = ["memory-compact-v1", "context-compact-v2"];
const fullRepresentations = ["representation-v2", "representation-v2-dated"];
const asymmetric = { text: i => observationText(i) + " star".repeat(i === 32 ? 0 : i === 31 ? 46 : 23) };
const fixtures = [
  { name: "fill", maxTokens: 3000 },
  { name: "asymmetric tail", maxTokens: 3000, options: asymmetric },
  { name: "asymmetric tail under 1,000 tokens", maxTokens: 1000, options: asymmetric },
  { name: "linked request without receipts", maxTokens: 3000, options: { withReceipts: false } },
];

function seededStore(seed) {
  let state = seed;
  const next = max => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % max;
  };
  const size = seed % 25 === 0 ? 80 + next(53) : 2 + next(15);
  const samples = [
    "星空 with tabs\tand newlines\n", ',"date":null,"body":"escaped"}', "🙂 e\u0301 \u2028",
    "go'TEST 123456789 ", "    \r\n", " telescope", "([{}])\\\"",
  ];
  const bodies = Array.from({ length: size }, (_, i) => {
    const piece = samples[next(samples.length)];
    const length = i % 17 === 16 ? 150 + next(60) : next(28);
    return observationText(i) + piece.repeat(length);
  });
  return {
    name: "seed " + seed,
    maxTokens: [64, 200, 900, 3000][seed % 4],
    options: { size, text: i => bodies[i], withReceipts: seed % 5 !== 0 },
    full: seed % 25 === 0 || seed === 3,
    withRaw: seed === 3,
  };
}

function withoutAssemblyTime(diagnostics) {
  const { assemblyMs, ...timings } = diagnostics.trace.timings;
  return { ...diagnostics, trace: { ...diagnostics.trace, timings } };
}

test("compact block bytes, selected IDs and diagnostics agree with the frozen walk", async t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const productionCount = text => encoding.encode(text, [], []).length;
  const counters = [
    ["o200k_base", { count: productionCount, compactBlockParts }, formatBlock],
    ["byte", { count: tokenCount }, byteFormat],
  ];
  let cases = 0, cuts = 0, fills = 0, oversized = 0;
  for (const [name, counter, block] of counters) {
    const stores = [...fixtures, ...Array.from({ length: 500 }, (_, i) => seededStore(i + 1))];
    for (const store of stores) {
      const options = { ...store.options, block, withRaw: store.withRaw };
      const { service } = fixture(counter, options);
      const { service: reference } = fixture(counter, { ...options, createService: referenceService });
      const full = fixtures.includes(store) || store.full;
      for (const representation of full ? [...compactRepresentations, ...fullRepresentations] : compactRepresentations) {
        const compact = compactRepresentations.includes(representation);
        const limits = compact ? [[undefined, false], [64, false], [24, false]]
          : [[undefined, false], [24, false], ...(options.withRaw ? [[24, true]] : [])];
        for (const [maxItems, raw] of limits) {
          const readRequest = { ...request, representation, raw, budget: { maxTokens: store.maxTokens,
            ...(maxItems !== undefined && { maxItems }) },
            ...(representation === "context-compact-v2" && { types: ["memory", "card"] }) };
          const label = [name, store.name, representation, "maxItems " + maxItems].join(", ");
          const actual = await service.readContext(readSet, readRequest);
          const expected = await reference.readContext(readSet, readRequest);
          assert.equal(block(actual.assembly), block(expected.assembly), label);
          assert.deepEqual(actual.diagnostics.items.map(({ ref }) => ref.id),
            expected.diagnostics.items.map(({ ref }) => ref.id), label);
          assert.equal(JSON.stringify(withoutAssemblyTime(actual.diagnostics)),
            JSON.stringify(withoutAssemblyTime(expected.diagnostics)), label);
          assert.equal(actual.snapshot, expected.snapshot, label);
          const { stops, omitted } = actual.diagnostics;
          if (raw) assert.ok(actual.assembly.items.some(item => item.ref.type === "raw"), label);
          if (stops.budget) cuts++;
          if (!stops.budget) fills++;
          if (omitted.oversized) oversized++;
          cases++;
        }
      }
    }
  }
  assert.ok(cuts > 0 && fills > 0 && oversized > 0);
  t.diagnostic(`${cases} equal, ${cuts} budget stops, ${fills} without budget stops, ${oversized} with oversized omissions`);
});
