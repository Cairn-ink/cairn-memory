import assert from "node:assert/strict";
import { test } from "node:test";
import { withOmissions } from "../src/service/context-read-evidence.mjs";
import { assemblyRefKey, COMPACT_CONTEXT_MAX_CARDS } from "../src/service/context-read-input.mjs";
import { meter, packLinkedCards } from "../src/service/context-read-pack.mjs";
import { prepareItem } from "../src/service/context-read-projection.mjs";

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
  document = false, missing = false } = {}) {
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
  };
  const result = pack(packed, picks, readSet, "星空", options, meter(options), () => {},
    fetch ? accepted => omitted || accepted < picks.length : undefined);
  return { result, calls, formats };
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
  const after = run(packLinkedCards, bodies);
  assert.equal(before.calls, 3 * n);
  assert.equal(after.result.diagnostics.trace.counterCalls, 7 + 3 * n);
  assert.equal(after.result.diagnostics.trace.counterCalls, before.result.diagnostics.trace.counterCalls);
  assert.ok(after.calls <= n + 3, `expected at most ${n + 3} host counts, got ${after.calls}`);
  assert.ok(after.formats <= 2 * n + 3);
});
