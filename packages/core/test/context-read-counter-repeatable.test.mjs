import assert from "node:assert/strict";
import { test } from "node:test";
import { compactBlockParts, formatBlock } from "../../../packaging/core-local/wire-tools.mjs";
import { CoreError } from "../src/errors.mjs";
import { fetchForAssembly } from "../src/service/context-read-assembly-evidence.mjs";
import { findCandidatesMethod } from "../src/service/context-read-find.mjs";
import { readContextMethod } from "../src/service/context-read.mjs";
import { fixture, request } from "./helpers/context-read-compact-fill.mjs";
import { readSet } from "./helpers/context-read-compact.mjs";

// One token per character keeps the split exact. Leave a distinct final part
// beyond 3,000 tokens and stay below the Document Card excerpt threshold.
const bodies = { a: "long ".repeat(760) + "end-marker", b: "First note.", c: "Second note." };
const input = { ...request, semantic: false, representation: "context-compact-v2",
  types: ["memory", "card"], includeCardFetchRefs: true };

// Give the fixture's single linked card three variants with the same source.
function createService({ storage, clock, contextReadCounter: counter }) {
  const { cardsForMemories, get, visibilityInputs } = storage.documentCards;
  const { evidence } = storage.contextRead;
  const original = ref => Object.hasOwn(bodies, ref.id) ? { ...ref, id: "field-notes" } : ref;
  const variant = (card, id) => ({ ...card, id, body: bodies[id] });
  storage.documentCards.cardsForMemories = async (...args) => (await cardsForMemories(...args))
    .flatMap(({ memoryId }) => Object.keys(bodies).map(cardId => ({ memoryId, cardId })));
  storage.documentCards.get = async (tx, scope, id) => variant(await get(tx, scope, "field-notes"), id);
  storage.documentCards.visibilityInputs = async (tx, scope, refs) =>
    (await visibilityInputs(tx, scope, refs.map(original))).map((row, i) =>
      ({ ...row, sourceWithheld: false, card: variant(row.card, refs[i].id) }));
  storage.contextRead.evidence = async (tx, set, refs) =>
    (await evidence(tx, set, refs.map(original))).map((row, i) => row.type === "card"
      ? { ...row, item: { ...row.item, ref: refs[i], body: bodies[refs[i].id] } } : row);
  const { findForAssembly } = findCandidatesMethod({ storage, clock });
  return { readContext: readContextMethod({ storage, clock, counter, format: formatBlock,
    find: findForAssembly, fetch: fetchForAssembly(storage) }) };
}

function read(flags = {}, fail, nth) {
  const events = [];
  let calls = 0;
  function record(kind, text) {
    events.push([kind, text]);
    if (kind === fail && ++calls === nth) throw new Error("host failure");
  }
  const counter = {
    ...flags,
    count(text) { record("count", text); return text.length; },
    *compactBlockParts(text) { record("parts", text); yield* compactBlockParts(text); },
  };
  const { service } = fixture(counter, { size: 1, withLinkedCard: true, createService });
  return { events, result: service.readContext(readSet, input) };
}

const texts = (events, kind) => events.filter(([name]) => name === kind).map(([, text]) => text);

test("no flag preserves every call through the first host failure", async () => {
  const { events, result } = read();
  const actual = await result;
  assert.deepEqual(actual.diagnostics.items.map(({ ref }) => ref.id), ["observation-0", "b", "c"]);
  assert.equal(actual.assembly.omissions, "Some items were omitted.");
  const blocks = texts(events, "parts").map(text => JSON.parse(text).value);
  const first = blocks.findIndex(block => block.items.some(item => item.body.includes("end-marker")));
  assert.ok(first >= 0 && blocks[first].items[1].body.length > 3000);
  // Each trial traverses the trial, current result and original memory pack.
  // The last traversal settles the notice for the rejected card.
  assert.deepEqual(blocks.slice(first).map(block => block.items.length), [2, 1, 1, 2, 1, 1, 3, 2, 1, 1]);
  assert.ok(texts(events, "count").some(text => text.includes("end-marker")));
  assert.equal(blocks[first - 1].omissions, undefined);
  assert.equal(blocks[first].omissions, actual.assembly.omissions);

  const seen = { count: 0, parts: 0 };
  for (const [i, [kind]] of events.entries()) {
    const failure = read({}, kind, ++seen[kind]);
    const code = kind === "count" ? "token_count_unavailable" : "internal_error";
    await assert.rejects(failure.result, error => error instanceof CoreError && error.code === code);
    assert.deepEqual(failure.events, events.slice(0, i + 1), `${kind} call ${seen[kind]}`);
  }
});

function withoutTimings(result) {
  const copy = structuredClone(result);
  delete copy.diagnostics.trace.timings;
  delete copy.diagnostics.candidates.trace.timings;
  return copy;
}

test("repeatable counters reduce host calls and preserve the complete non-timing result", async t => {
  const ordinary = read();
  const expected = await ordinary.result;
  const repeatable = read({ repeatable: true });
  assert.deepEqual(withoutTimings(await repeatable.result), withoutTimings(expected));
  for (const kind of ["count", "parts"]) {
    const before = texts(ordinary.events, kind).length;
    const after = texts(repeatable.events, kind).length;
    t.diagnostic(`${kind} with/without = ${after}/${before}`);
    assert.ok(after < before);
  }
});

test("only literal true opts in to repeatable counting", async () => {
  const ordinary = read();
  await ordinary.result;
  for (const repeatable of [1, "true", false]) {
    const run = read({ repeatable });
    await run.result;
    assert.deepEqual(run.events, ordinary.events);
  }
});
