import assert from "node:assert/strict";
import { test } from "node:test";
import { withOmissions } from "../src/service/context-read-evidence.mjs";
import { assemblyRefKey, COMPACT_CONTEXT_MAX_CARDS } from "../src/service/context-read-input.mjs";
import { meter, packLinkedCards } from "../src/service/context-read-pack.mjs";
import { prepareItem } from "../src/service/context-read-projection.mjs";

import { compactBlockParts, formatBlock } from "../../../packaging/core-local/wire-tools.mjs";
import { get_encoding } from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";

// The compact walk reference delegates linked cards to production. Keep the uncached loop here.
const LINKED_CARD_TOKENS = 3000;
function reference(packed, picks, readSet, query, { fitsBytes, includeCompactItemRank, reserveOmissions }, metering, active, itemsOmitted) {
  const { block, tokens, trace, countBlock } = metering;
  /** @type {Map<string, { card: PreparedItem, detail: PackDiagnostics["items"][number], item: ContextCompactAssemblyItem }[]>} */
  const attached = new Map();
  const seen = new Set();
  let remaining = LINKED_CARD_TOKENS, accepted = 0;
  let result = packed;
  const ranks = new Map(packed.selected.map(item => [assemblyRefKey(item.evidence.item.ref), item.rank]));
  for (const { memory: linkedFrom, evidence } of picks) {
    if (accepted === COMPACT_CONTEXT_MAX_CARDS) break;
    active();
    const key = assemblyRefKey(linkedFrom);
    const rank = ranks.get(key);
    if (rank === undefined) continue;
    const ref = evidence.item.ref;
    if (ref.type !== "card") continue;
    const cardKey = assemblyRefKey(ref);
    if (seen.has(cardKey) || (reserveOmissions && !evidence.cardFetchRef)) continue;
    seen.add(cardKey);
    const card = prepareItem(evidence, readSet, rank, "current", query);
    active();
    let cost = reserveOmissions ? 0 : tokens(card.body);
    active();
    if (cost > remaining) continue;
    /** @type {PackDiagnostics["items"][number]} */
    const detail = { ref, linkedFrom, excerpted: card.excerpted, body: { tokens: cost }, fence: evidence.fence, sources: [],
      ...(includeCompactItemRank && { rank }) };
    const previous = attached.get(key) ?? [];
    /** @type {ContextCompactAssemblyItem} */
    const item = { date: card.date ?? null, body: card.body, ...(reserveOmissions && evidence.cardFetchRef && {
      ...(card.excerpted && { excerpt: /** @type {const} */ ("Card excerpt.") }), ref: evidence.cardFetchRef,
    }) };
    attached.set(key, [...previous, { card, detail, item }]);
    const details = packed.details.flatMap(detail =>
      [detail, ...(attached.get(assemblyRefKey(detail.ref)) ?? []).map(entry => entry.detail)]);
    const value = { ...packed.value, items: packed.value.items.flatMap((item, i) =>
      [item, ...(attached.get(assemblyRefKey(packed.details[i].ref)) ?? []).map(({ item }) => item)]) };
    const selected = packed.selected.flatMap(item =>
      [item, ...(attached.get(assemblyRefKey(item.evidence.item.ref)) ?? []).map(entry => entry.card)]);
    const diagnostics = { ...packed.diagnostics, items: details, trace: trace() };
    active();
    const formatted = block(value, details);
    const withoutNotice = reserveOmissions ? withOmissions(value, false) : null;
    const plain = withoutNotice ? block(withoutNotice, details) : null;
    let exceedsCardBudget = cost > remaining;
    if (itemsOmitted && plain !== null) {
      const notice = itemsOmitted(accepted + 1);
      const total = tokens(notice ? formatted : plain, countBlock);
      cost = Math.max(0, total - tokens(block(withOmissions(result.value, notice), result.details), countBlock));
      detail.body.tokens = cost;
      exceedsCardBudget = total - tokens(block(withOmissions(packed.value, notice), packed.details), countBlock) > LINKED_CARD_TOKENS;
    }
    active();
    if (exceedsCardBudget || !fitsBytes(value, formatted, diagnostics, selected, packed.used) ||
        (withoutNotice && plain !== null && !fitsBytes(withoutNotice, plain, diagnostics, selected, packed.used))) {
      attached.set(key, previous);
      continue;
    }
    result = { ...packed, value, details, selected, diagnostics };
    remaining -= cost;
    accepted++;
  }
  if (accepted) {
    const cardTrace = trace();
    result.diagnostics.trace = {
      timings: { assemblyMs: packed.diagnostics.trace.timings.assemblyMs + cardTrace.timings.assemblyMs },
      counterCalls: packed.diagnostics.trace.counterCalls + cardTrace.counterCalls,
    };
  }
  return result;
}

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null] };
const ref = (type, id) => ({ type, scope, id, revision: 1 });
const format = (value, refs) => JSON.stringify({ value, refs });

function run(pack, bodies, { session = false, fetch = true, omitted = false, limit = Infinity,
  document = false, missing = false, host = {}, observe = false } = {}) {
  const memories = [ref("memory", "a"), ref("memory", "b")];
  const details = memories.map(ref => ({ ref }));
  const value = withOmissions({ items: memories.map(({ id }) => ({ date: null, body: id })) }, fetch);
  const selected = memories.map((ref, rank) => ({ rank, evidence: { item: { ref } } })).reverse();
  const trace = { timings: { assemblyMs: 0 }, counterCalls: 7 };
  const packed = { value, selected, details, used: 80, diagnostics: { items: details, trace } };
  const order = session ? details : selected.map(item => item.evidence.item);
  const picks = bodies.map((body, i) => ({
    memory: order[i % order.length].ref,
    evidence: { item: { type: "card", ref: { ...ref("card", String(i)), bodyRevision: 1 }, body, title: "星" },
      documentCard: document, fence: "12345678", sources: [],
      ...(fetch && !(missing && i % 3 === 0) && { cardFetchRef: "fetch-" + i }) },
  }));
  let calls = 0, formats = 0;
  const options = {
    includeCompactItemRank: session, reserveOmissions: fetch, now: () => 0, deadline: Infinity,
    format(value, refs) { formats++; return format(value, refs); },
    count(text) {
      calls++;
      return text.length + 3 * (text.match(/星空/gu)?.length ?? 0) + (text.includes('"omissions"') ? 200 : 0);
    },
    fitsBytes: (_, text) => Buffer.byteLength(text) <= limit,
    ...host,
  };
  const metering = meter(options);
  const snapshots = [], checks = [];
  if (observe) {
    const { trace } = metering;
    metering.trace = () => { const snapshot = trace(); snapshots.push(snapshot); return snapshot; };
    const { fitsBytes } = options;
    options.fitsBytes = (...args) => { checks.push(structuredClone(args)); return fitsBytes(...args); };
  }
  const result = pack(packed, picks, readSet, "星空", options, metering, () => {},
    fetch ? accepted => omitted || accepted < picks.length : undefined);
  return { result, calls, formats, snapshots, checks, stops: metering.stops, final: metering.trace() };
}

test("same output for linked and session card picks across notice and budget changes", () => {
  function compare(bodies, options) {
    const expected = run(reference, bodies, options).result;
    const actual = run(packLinkedCards, bodies, options).result;
    // A fixed clock makes even the timing fields comparable.
    assert.deepEqual(actual, expected);
    assert.equal(JSON.stringify(actual), JSON.stringify(expected));
    return expected;
  }
  assert.equal(compare(["one", "two"], {}).details.length, 4);
  assert.equal(compare(["one", "two"], { omitted: true }).details.length, 4);
  // The second trial drops the notice. Subtracting the larger noticed base would admit it.
  assert.equal(compare(["x", "y".repeat(2900)], {}).details.length, 3);
  const single = compare(["星空"], {});
  const refs = single.details.map(({ ref: { id, scope } }) => ({ id, scope }));
  const plainBytes = Buffer.byteLength(format(withOmissions(single.value, false), refs));
  assert.equal(compare(["星空"], { limit: plainBytes }).details.length, 2);
  const long = "星空 and sky ".repeat(500);
  const samples = ["星空", long, "tiny", "x".repeat(3001), 'escaped"\n🙂'];
  for (let n = 0; n <= 24; n++) {
    const bodies = Array.from({ length: n }, (_, i) => samples[(i + n) % samples.length]);
    for (const session of [false, true]) for (const fetch of [false, true]) {
      for (const omitted of [false, true]) for (const limit of [plainBytes, 380, Infinity]) {
        compare(bodies, { session, fetch, omitted, limit, document: n % 2 === 0, missing: n % 3 === 0 });
      }
    }
  }
});

test("fewer host counts preserve logical counterCalls", () => {
  const n = 24;
  const bodies = ["first", ...Array(n - 1).fill("x".repeat(3100))];
  const before = run(reference, bodies);
  const after = run(packLinkedCards, bodies, { host: { repeatable: true } });
  assert.equal(before.calls, 3 * n);
  assert.equal(after.result.diagnostics.trace.counterCalls, 7 + 3 * n);
  assert.equal(after.result.diagnostics.trace.counterCalls, before.result.diagnostics.trace.counterCalls);
  assert.ok(after.calls <= n + 3, `expected at most ${n + 3} host counts, got ${after.calls}`);
  assert.ok(after.formats <= 2 * n + 3);
});

test("without opt-in preserve host calls and every failure point", () => {
  function record(pack, bodies, split, fetch, failCount, failSplit) {
    const events = [];
    let counts = 0, traversals = 0;
    const host = {
      format(...args) { events.push(["format", ...structuredClone(args)]); return format(...args); },
      count(text) {
        events.push(["count", text]);
        if (++counts === failCount) throw Error("capacity");
        return text.length;
      },
      ...(split && { *compactBlockParts(text) {
        events.push(["split", text]);
        if (++traversals === failSplit) throw Error("traversal");
        yield* compactBlockParts(text);
      } }),
    };
    try {
      return { result: run(pack, bodies, { host, fetch }).result, events, counts, traversals };
    } catch (error) {
      return { error: [error.name, error.code, error.message], events, counts, traversals };
    }
  }
  for (const bodies of [["one"], ["first", "large ".repeat(600), "last"]]) {
    for (const split of [false, true]) for (const fetch of [true, false]) {
      const trial = (pack, ...fail) => record(pack, bodies, split, fetch, ...fail);
      const expected = trial(reference);
      assert.ok(expected.result);
      for (let k = 1; k <= expected.counts; k++) assert.deepEqual(trial(packLinkedCards, k), trial(reference, k));
      for (let k = 1; k <= expected.traversals; k++) {
        assert.deepEqual(trial(packLinkedCards, undefined, k), trial(reference, undefined, k));
      }
      assert.deepEqual(trial(packLinkedCards), expected);
    }
  }
});

test("oversized cards cut characters counted by at least 70 percent", t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const bodies = Array.from({ length: 24 }, (_, i) =>
    Array.from({ length: 1000 }, (_, j) => `觀測星空時記錄雲層與光線，Sky ${i} ${j} `).join("").slice(0, 18000));
  function measure(pack) {
    let chars = 0;
    const host = { repeatable: true, format: formatBlock, compactBlockParts,
      count(text) { chars += text.length; return encoding.encode(text, [], []).length; } };
    const output = run(pack, bodies, { host, observe: true });
    return { chars, output };
  }
  const before = measure(reference), after = measure(packLinkedCards);
  assert.deepEqual(after.output, before.output);
  assert.equal(after.output.result.details.length, 2);
  t.diagnostic(`characters counted ${before.chars}/${after.chars}`);
  assert.ok(after.chars <= before.chars * 0.3);
});

test("opted-in local counts preserve traces, byte checks and exact budget edges", t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const count = text => encoding.encode(text, [], []).length;
  function compare(bodies, options) {
    function trial(pack) {
      let ticks = 0;
      const host = { repeatable: true, format: formatBlock, compactBlockParts, count,
        now() { ticks++; return 0; } };
      const output = run(pack, bodies, { ...options, host, observe: true });
      return { ...output, ticks };
    }
    const expected = trial(reference);
    assert.deepEqual(trial(packLinkedCards), expected);
    return expected.result;
  }
  const long = "星空，clouds and rain。".repeat(700);
  for (const session of [false, true]) for (const fetch of [true, false]) for (const omitted of [false, true]) {
    const options = { session, fetch, omitted };
    // Each additional " a" contributes one token, including in the formatted body.
    const sample = compare([" a".repeat(2800)], options);
    const edge = 2800 + LINKED_CARD_TOKENS - sample.details.find(detail => detail.linkedFrom).body.tokens;
    const near = [-1, 0, 1].map(delta => " a".repeat(edge + delta));
    for (const [i, body] of near.entries()) {
      const result = compare([body], options);
      assert.equal(result.details.length, i === 2 ? 2 : 3);
      if (i < 2) assert.equal(result.details.find(detail => detail.linkedFrom).body.tokens, LINKED_CARD_TOKENS - 1 + i);
    }
    assert.equal(compare([long], options).details.length, 2);
    assert.ok(compare([long], { ...options, document: true }).details.some(detail => detail.excerpted));
    const samples = ["tiny", long, ...near, '星空"\n🙂'];
    for (let n = 0; n <= 24; n++) {
      const bodies = Array.from({ length: n }, (_, i) => samples[(i + n) % samples.length]);
      compare(bodies, { ...options, document: n % 2 === 0, limit: n % 3 ? Infinity : 400 });
    }
  }
});
