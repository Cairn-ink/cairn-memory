import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { get_encoding } from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
import { compactBlockParts, formatBlock } from "../../../packaging/core-local/wire-tools.mjs";
import { FRAMING } from "../src/service/context-read-projection.mjs";
import { format as byteFormat, readSet, tokenCount } from "./helpers/context-read-compact.mjs";
import { fixture, observationText, request } from "./helpers/context-read-compact-fill.mjs";

async function loadReference(variant) {
  const serviceUrl = new URL(`../src/service/index.mjs?${variant}`, import.meta.url).href;
  const referenceUrl = new URL(`../src/service/context-read.mjs?${variant}`, import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === serviceUrl && specifier === "./context-read.mjs") {
        return next(referenceUrl, context);
      }
      if (context.parentURL === referenceUrl && specifier === "./context-read-pack.mjs") {
        return next(new URL("./helpers/context-read-pack-reference.mjs", import.meta.url).href, context);
      }
      if (variant === "frozen-bound" && context.parentURL === referenceUrl && specifier === "./context-read-input.mjs") {
        return next(new URL("./helpers/context-read-input-reference.mjs", import.meta.url).href, context);
      }
      return next(specifier, context);
    },
  });
  const { createMemoryService } = await import(serviceUrl).finally(() => hook.deregister());
  return createMemoryService;
}
const referenceService = await loadReference("frozen-walk");
const legacyReferenceService = await loadReference("frozen-bound");

const compactRepresentations = ["memory-compact-v1", "context-compact-v2"];
const fullRepresentations = ["representation-v2", "representation-v2-dated"];
const asymmetric = { text: i => observationText(i) + " star".repeat(i === 32 ? 0 : i === 31 ? 46 : 23) };
const linked = { name: "linked request without receipts", maxTokens: 3000,
  options: { withReceipts: false, withLinkedCard: true } };
const fixtures = [
  { name: "fill", maxTokens: 3000 },
  { name: "asymmetric tail", maxTokens: 3000, options: asymmetric },
  { name: "asymmetric tail under 1,000 tokens", maxTokens: 1000, options: asymmetric },
  linked,
];

function seededRandom(seed) {
  let state = seed;
  return max => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % max;
  };
}

function seededStore(seed) {
  const next = seededRandom(seed);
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

function tickingClock() {
  let reads = 0;
  return { now: () => reads++, reads: () => reads, reset() { reads = 0; } };
}

const rejectionStore = {
  size: 3, text: i => ["first memory", " oversized".repeat(180), "last memory"][i],
};
const rejectionRequest = { ...request, semantic: false, budget: { maxItems: 24, maxTokens: 100 } };

function assertSamePack(actual, expected, block, label) {
  assert.equal(block(actual.assembly), block(expected.assembly), label);
  assert.deepEqual(actual.diagnostics.items.map(({ ref }) => ref.id),
    expected.diagnostics.items.map(({ ref }) => ref.id), label);
  assert.equal(actual.snapshot, expected.snapshot, label);
  assert.deepEqual(withoutAssemblyTime(actual.diagnostics), withoutAssemblyTime(expected.diagnostics), label);
}

function counters(encoding) {
  return [
    ["o200k_base", { count: text => encoding.encode(text, [], []).length, compactBlockParts }, formatBlock],
    ["byte", { count: tokenCount }, byteFormat],
  ];
}

function* readCases(store, { full, semantic = true } = {}) {
  for (const representation of full ? [...compactRepresentations, ...fullRepresentations] : compactRepresentations) {
    const compact = compactRepresentations.includes(representation);
    const limits = compact ? [[undefined, false], [64, false], [24, false]]
      : [[undefined, false], [24, false], ...(store.withRaw ? [[24, true]] : [])];
    for (const [maxItems, raw] of limits) {
      yield {
        label: [store.name, representation, "maxItems " + maxItems, ...(raw ? ["Raw"] : [])].join(", "),
        readRequest: { ...request, semantic, representation, raw, budget: { maxTokens: store.maxTokens,
          ...(maxItems !== undefined && { maxItems }) },
        ...(representation === "context-compact-v2" && { types: ["memory", "card"] }) },
      };
    }
  }
}

test("compact reads without slice counts keep the frozen 64-candidate pack", async t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const counter = { count: text => encoding.encode(text, [], []).length };
  const options = { block: formatBlock, withLinkedCard: true };
  const { service } = fixture(counter, options);
  const { service: reference } = fixture(counter, { ...options, createService: legacyReferenceService });
  let equal = 0;
  for (const representation of compactRepresentations) {
    for (const maxItems of [undefined, 1, 24, 64]) {
      const label = `${representation}, maxItems ${maxItems}`;
      const readRequest = { ...request, representation,
        types: representation === "context-compact-v2" ? ["memory", "card"] : ["memory"],
        budget: { ...request.budget, ...(maxItems !== undefined && { maxItems }) } };
      const expected = await reference.readContext(readSet, readRequest);
      const actual = await service.readContext(readSet, readRequest);
      assert.equal(expected.diagnostics.candidates.count, 64, label);
      assert.equal(actual.diagnostics.candidates.count, 64, label);
      assert.ok(actual.diagnostics.items.filter(({ ref }) => ref.type === "memory").length <= (maxItems ?? 64), label);
      assert.equal(actual.diagnostics.budget.maxItems, maxItems ?? 64, label);
      assertSamePack(actual, expected, formatBlock, label);
      assert.deepEqual(actual.diagnostics, expected.diagnostics, label);
      equal++;
    }
    for (const maxItems of [65, 96, 97]) {
      const readRequest = { ...request, representation, budget: { ...request.budget, maxItems } };
      await assert.rejects(reference.readContext(readSet, readRequest), { code: "invalid_input" });
      await assert.rejects(service.readContext(readSet, readRequest), { code: "invalid_input" });
    }
  }
  t.diagnostic(`no-hook packs: ${equal}/${equal} equal`);
});

for (const deadlineMs of [36, 44]) {
  test(`token rejection preserves the packing deadline at ${deadlineMs} ms`, async t => {
    const encoding = get_encoding("o200k_base");
    t.after(() => encoding.free());
    const [, counter] = counters(encoding)[0];
    const options = { ...rejectionStore, block: formatBlock };
    const readRequest = { ...rejectionRequest, deadlineMs };
    const { service } = fixture(counter, { ...options, now: tickingClock().now });
    const { service: reference } = fixture(counter, { ...options, now: tickingClock().now, createService: referenceService });
    const expected = await reference.readContext(readSet, readRequest);
    const actual = await service.readContext(readSet, readRequest);
    t.diagnostic(`tokens ${expected.diagnostics.budget.used}/${actual.diagnostics.budget.used}, counterCalls ${expected.diagnostics.trace.counterCalls}/${actual.diagnostics.trace.counterCalls} (reference/actual)`);
    assertSamePack(actual, expected, formatBlock, `deadline ${deadlineMs}`);
  });
}

test("compact block bytes, selected IDs and diagnostics agree with the frozen walk", async t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  let cases = 0, cuts = 0, fills = 0, oversized = 0;
  for (const [name, counter, block] of counters(encoding)) {
    const stores = [...fixtures, ...Array.from({ length: 500 }, (_, i) => seededStore(i + 1))];
    for (const store of stores) {
      const options = { ...store.options, block, withRaw: store.withRaw };
      const { service } = fixture(counter, options);
      const { service: reference } = fixture(counter, { ...options, createService: referenceService });
      const full = fixtures.includes(store) || store.full;
      for (const { readRequest, label: readLabel } of readCases(store, { full })) {
        const label = name + ", " + readLabel;
        const actual = await service.readContext(readSet, readRequest);
        const expected = await reference.readContext(readSet, readRequest);
        assertSamePack(actual, expected, block, label);
        const { stops, omitted } = actual.diagnostics;
        if (readRequest.raw) assert.ok(actual.assembly.items.some(item => item.ref.type === "raw"), label);
        if (store === linked && readRequest.representation === "context-compact-v2") {
          assert.ok(actual.diagnostics.items.some(item => item.ref.id === "field-notes" &&
            item.linkedFrom?.id === "observation-0"), label);
        }
        if (stops.budget) cuts++;
        if (!stops.budget) fills++;
        if (omitted.oversized) oversized++;
        cases++;
      }
    }
  }
  assert.ok(cuts > 0 && fills > 0 && oversized > 0);
  t.diagnostic(`${cases} equal, ${cuts} budget stops, ${fills} without budget stops, ${oversized} with oversized omissions`);
});

async function readAt(service, clock, readRequest, deadlineAtMs) {
  clock.reset();
  try {
    return { result: await service.readContext(readSet, { ...readRequest, deadlineMs: 5000 }, { deadlineAtMs }) };
  } catch (error) {
    if (error.code !== "index_unavailable") throw error;
    return { error: { code: error.code, diagnostics: error.diagnostics } };
  }
}

test("packing stays on the frozen clock schedule at every deadline", async t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());

  // Adjacent deadlines sign the same fixture evidence. Reuse exact Web Crypto
  // signatures for this test's key to keep the exhaustive sweep inexpensive.
  const { subtle } = globalThis.crypto;
  const cursorKey = await subtle.importKey("raw", new Uint8Array(32), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sign = subtle.sign.bind(subtle);
  const signatures = new Map();
  Object.defineProperty(subtle, "sign", { configurable: true, value(algorithm, key, data) {
    if (key !== cursorKey || algorithm !== "HMAC") return sign(algorithm, key, data);
    const input = Buffer.from(data).toString("base64");
    if (!signatures.has(input)) signatures.set(input, sign(algorithm, key, data));
    return signatures.get(input);
  } });
  t.after(() => { delete subtle.sign; });

  // The fixed-clock matrix also covers the larger seeded stores.
  const seeded = [seededStore(3)];
  for (let seed = 1; seeded.length < 100; seed++) {
    if (seed === 3) continue;
    const store = seededStore(seed);
    if (store.options.size <= 6) seeded.push(store);
  }
  const rejection = { name: "token rejection", maxTokens: 100, options: rejectionStore };
  const linkedSmall = { ...linked, options: { ...linked.options, size: 8 } };
  const stores = [rejection, linkedSmall, ...seeded];
  let cases = 0, reads = 0, refused = 0, cut = 0, attached = 0, longest = 0;
  for (const [name, counter, block] of counters(encoding)) {
    for (const store of stores) {
      signatures.clear();
      const actualClock = tickingClock(), referenceClock = tickingClock();
      const options = { ...store.options, block, withRaw: store.withRaw, cursorKey };
      // Adjacent deadlines format many of the same texts. Reuse their exact
      // counts across reads here while each walk still meters every trial.
      const counts = new Map();
      const sweepCounter = counter.compactBlockParts ? { ...counter, count(text) {
        if (!counts.has(text)) counts.set(text, counter.count(text));
        return counts.get(text);
      } } : counter;
      const { service } = fixture(sweepCounter, { ...options, now: actualClock.now });
      const { service: reference } = fixture(sweepCounter,
        { ...options, now: referenceClock.now, createService: referenceService });
      for (const { readRequest, label: readLabel } of readCases(store, { full: true, semantic: false })) {
        const { result: complete } = await readAt(reference, referenceClock, readRequest, Infinity);
        // Raw packing can reserve up to 250 ms for the fallback walk.
        const end = referenceClock.reads() + 1 + (readRequest.raw ? 250 : 0);
        assert.equal(complete.diagnostics.stops.deadline, false);
        assert.ok(end < 5000);
        longest = Math.max(longest, end);
        for (let deadline = 0; deadline <= end; deadline++) {
          const label = `${name}, ${readLabel}, deadline ${deadline}`;
          const expected = await readAt(reference, referenceClock, readRequest, deadline);
          const actual = await readAt(service, actualClock, readRequest, deadline);
          assert.equal(actualClock.reads(), referenceClock.reads(), label);
          if (expected.error) {
            assert.deepEqual(actual, expected, label);
            refused++;
          } else {
            assert.ok(actual.result, label);
            assertSamePack(actual.result, expected.result, block, label);
            if (actual.result.diagnostics.stops.deadline) cut++;
            if (actual.result.diagnostics.items.some(item => item.linkedFrom)) attached++;
            if (deadline === end) assertSamePack(actual.result, complete, block, label);
          }
          reads++;
        }
        cases++;
      }
    }
  }
  assert.ok(refused > 0 && cut > 0 && attached > 0);
  t.diagnostic(`deadline sweep: ${reads}/${reads} equal across ${cases} cases and ${seeded.length} seeded stores, max deadline ${longest} ms, ${refused} refusals, ${cut} packing deadline stops, ${attached} with linked cards`);
});

test("cached compact slices preserve the whole block token IDs and count", t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const encode = text => Array.from(encoding.encode(text, [], []));
  const next = seededRandom(41);
  const samples = ["漢字 Ångström élève", "e\u0301 а\u0308 \u0301", "we're L’été 'll I'VE",
    "123456789٠١٢ ９８７", "👩🏽‍🚀🙂🏳️‍🌈", "a".repeat(512), " ".repeat(513),
    'escaped {"date":null,"body":"text"} \\ " \\', "\n\r\t\u2028\u0000"];
  const cached = new Map();
  let hits = 0;
  const blocks = 256;
  for (let i = 0; i < blocks; i++) {
    const bodies = i === 0 ? [] : i === 1 ? samples : Array.from({ length: 1 + next(9) }, (_, index) =>
      index % 3 === 0 ? samples[i % samples.length] :
        Array.from({ length: 1 + next(8) }, () => samples[next(samples.length)]).join(""));
    const full = formatBlock({ framing: FRAMING, items: bodies.map((body, index) =>
      ({ date: index % 2 ? null : "2026-01-01T00:00Z", body })) });
    const slices = Array.from(compactBlockParts(full), part => {
      if (cached.has(part)) hits++;
      else cached.set(part, encode(part));
      return cached.get(part);
    });
    const whole = encode(full);
    assert.equal(slices.reduce((sum, ids) => sum + ids.length, 0), whole.length, `block ${i}`);
    assert.deepEqual(slices.flat(), whole, `block ${i}`);
  }
  assert.ok(hits > 0);
  t.diagnostic(`slice property: ${blocks}/${blocks} equal with ${hits} cached slice hits`);
});
