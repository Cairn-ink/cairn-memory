import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createBM25 } from "../src/retrieval/bm25.mjs";
import { fetchForAssembly } from "../src/service/context-read-assembly-evidence.mjs";
import { fetchEvidenceMethod } from "../src/service/context-read-fetch.mjs";
import { findCandidatesMethod } from "../src/service/context-read-find.mjs";
import { readTokenSigner } from "../src/service/context-read-tokens.mjs";
import { readContextMethod } from "../src/service/context-read.mjs";
import { buildDocumentCard } from "../src/routing/index.mjs";
import { decodeSnapshot, fixture, format, input, readSet, tokenCount } from "./helpers/context-read-compact.mjs";
import { hostedScope as scope, memory, serviceFake } from "./helpers/service-fake.mjs";

const representation = "context-compact-v2";
const v2 = { ...input, representation, types: ["memory", "card"] };
const golden = JSON.parse(readFileSync(new URL("./fixtures/context-read-compact-parity.json", import.meta.url), "utf8"));
const unmatched = { body: "The observatory stairs need sanding.", occurredAt: null };
const identity = { storeId: "fixture", cursorKey: new TextEncoder().encode("fixture signing material") };

function setup(corpus = [...golden.corpus, unmatched], {
  count = tokenCount, render = format, rank = false, port = true, legacy = false, withReceipts = true,
  monotonicMs = () => 0, onLookup, onCardEvidence,
} = {}) {
  const entries = corpus.map(({ body, occurredAt }, i) => {
    const row = memory("observation-" + i, { text: body });
    const ref = { type: "memory", scope, id: row.id, revision: row.revision };
    const receipt = { id: "receipt-" + i, client: "fixture", sessionId: "observation", eventId: String(i), role: "user",
      excerpt: "Observation receipt", createdAtMs: i, occurredAtMs: occurredAt == null ? null : Date.parse(occurredAt) };
    return { row, ref, receipt };
  });
  const byId = new Map(entries.map(entry => [entry.row.id, entry]));
  const { storage, calls, commitForget } = serviceFake({ rows: entries.map(entry => entry.row) });
  const clock = { nowMs: () => 0, monotonicMs };
  const cards = new Map(), memoryStates = new Map(), lookups = [], hydrations = [];
  const evidence = (tx, refs) => refs.map(ref => {
    if (ref.type === "card") {
      const card = cards.get(ref.id);
      if (!card) return null;
      return { type: "card", lineageStamp: null, item: {
        type: "card", ref: { ...ref, scope: card.scope, revision: card.revision, bodyRevision: card.bodyRevision },
        title: card.title, body: card.body, state: "active", origin: legacy ? "engine" : card.origin,
        triggerMemoryRefs: card.sourceMemories.map(({ id }) => byId.get(id).ref),
        bindings: [], support: {}, qualification: {}, provenance: {},
      } };
    }
    const entry = byId.get(ref.id);
    if (!entry || !tx.rows.includes(entry.row)) return null;
    return { type: "memory", ref: entry.ref, text: entry.row.text, metadata: { state: "active", reviewState: "none",
      filing: { status: "unfiled" }, kind: "fact", origin: "explicit", confidence: 1 },
      qualification: null, attribution: { status: "unassessed", commitment: "unknown" }, sourceAccess: "available",
      receipts: withReceipts ? [entry.receipt] : [], receiptCoverage: { status: "complete", included: Number(withReceipts), omitted: 0 } };
  });
  Object.assign(storage.capabilities, { contextRead: true, documentCards: true });
  storage.contextRead = {
    maintenanceAvailable: true,
    async identity() { return identity; },
    async observeIndex(_tx, _set, { types }) {
      assert.deepEqual(types, ["memory"]);
      return { indexState: "current", ready: true, byType: { memory: { eligible: entries.length, indexed: entries.length } },
        maintenance: { available: true, state: "ready", buildState: "ready", reason: null, progress: null } };
    },
    async lexical(tx, _set, { types }, query, depth) {
      assert.deepEqual(types, ["memory"]);
      assert.equal(depth, 64);
      const index = createBM25(tx.rows.map(({ id, text }) => ({ ref: { namespace: scope.namespace, type: "memory", id }, text })), depth);
      const { rows, matched } = index.searchWithCount(query, depth);
      return { matched, rows: rows.map(({ ref, score }) => ({ ref: byId.get(ref.id).ref, score })) };
    },
    // Keep generations fixed so a forgotten card source can exercise its own delivery verdict.
    async snapshotState(_tx, _set, types) { return [{ memory: 1, ...(types.includes("card") && { card: 2, lineage: "current" }) }]; },
    async evidence(tx, _set, refs) {
      hydrations.push({ tx, types: refs.map(({ type }) => type) });
      if (refs.some(({ type }) => type === "card")) onCardEvidence?.();
      return evidence(tx, refs);
    },
    async documentCardAmendmentSource() { assert.fail("compact read loaded amendments"); },
  };
  storage.documentCards = {
    async get(tx, callerScope, id) {
      assert.ok(tx.options.readOnly);
      assert.deepEqual(callerScope, scope);
      return cards.get(id) ?? null;
    },
    ...(port && { async cardsForMemories(tx, target, ids) {
      assert.ok(tx.options.readOnly);
      assert.deepEqual(target, scope);
      lookups.push({ tx, ids });
      onLookup?.();
      return [...cards.values()].flatMap(({ id: cardId, sourceMemories, extraLinks = [] }) =>
        [...sourceMemories, ...extraLinks].flatMap(({ id: memoryId }) => ids.includes(memoryId) ? [{ memoryId, cardId }] : []));
    } }),
    ...(!legacy && { async visibilityInputs(tx, target, refs) {
      assert.ok(tx.options.readOnly);
      return refs.map(({ id }) => {
        const card = cards.get(id);
        return card && { card, requestedScope: target, sourceWithheld: card.sourceWithheld,
          textFacts: [], memoryStates: new Map(card.sourceMemories.map(({ id, revision }) =>
            [id, memoryStates.get(id) ?? (tx.forgotten.has(id) ? { status: "forgotten" } :
              { status: "visible", revision, correctedRevisions: [] })])),
          version: { revision: card.revision, bodyRevision: card.bodyRevision } };
      });
    } }),
  };
  const { findForAssembly, startAssemblyEmbedding } = findCandidatesMethod({ storage, clock });
  const readContext = readContextMethod({ storage, clock, find: findForAssembly, startEmbedding: startAssemblyEmbedding,
    fetch: fetchForAssembly(storage), counter: { count }, format: render, includeCompactItemRank: rank });
  const fetchEvidence = fetchEvidenceMethod(storage);
  return {
    addCard(id, indexes, overrides = {}) {
      const card = { id, scope, origin: "manual", title: "Document", body: "The original notes.", revision: 6, bodyRevision: 2,
        date: null, sourceMessage: null, sentences: [], stale: [], amendments: [],
        sourceMemories: indexes.map(i => ({ id: entries[i].ref.id, revision: entries[i].ref.revision })), ...overrides };
      cards.set(card.id, card);
      return card;
    },
    ref: i => entries[i].ref, forget: i => commitForget(entries[i].row),
    state: (i, state) => memoryStates.set(entries[i].ref.id, state),
    lookups, hydrations, calls,
    read: (overrides, options) => readContext(readSet, { ...v2, ...overrides }, options),
    v1: overrides => readContext(readSet, { ...input, ...overrides }),
    fetch: args => fetchEvidence(readSet, args),
  };
}

const cardDetails = result => result.diagnostics.items.filter(({ ref }) => ref.type === "card");
function assertMemoryParity(v2Result, v1Result) {
  const memorySlots = v2Result.diagnostics.items.flatMap((detail, i) => detail.ref.type === "memory" ? [i] : []);
  assert.deepEqual(memorySlots.map(i => v2Result.assembly.items[i]), v1Result.assembly.items);
  assert.deepEqual(memorySlots.map(i => v2Result.diagnostics.items[i]), v1Result.diagnostics.items);
  const before = decodeSnapshot(v1Result.snapshot);
  const after = decodeSnapshot(v2Result.snapshot);
  assert.deepEqual(after.refs.filter(([, type]) => type === "memory"), before.refs);
  assert.equal(v2Result.diagnostics.budget.used, v1Result.diagnostics.budget.used);
}

test("compact v2 input accepts both type orders and requires current memories with Raw explicitly off", async () => {
  const { read } = setup();
  for (const types of [["memory"], ["memory", "card"], ["card", "memory"]]) {
    const result = await read({ types });
    assert.equal(result.diagnostics.representation, representation);
    assert.deepEqual(result.assembly.items, golden.items);
  }
  for (const overrides of [
    { types: ["card"] }, { types: [] }, { types: ["memory", "memory"] }, { types: ["memory", "card", "card"] },
    { types: ["memory", "raw"] }, { types: undefined }, { intent: "history" }, { intent: undefined },
    { raw: true }, { raw: undefined }, { raw: 0 }, { cursor: "cursor" }, { sources: true }, { semantic: "off" },
    { budget: { maxItems: 65 } }, { budget: { maxTokens: 63 } }, { budget: { maxTokens: 6001 } },
  ]) await assert.rejects(read(overrides), { code: "invalid_input" });
});

test("compact v2 no-card results match v1 on the compact parity fixture", async () => {
  const { read } = fixture(golden.corpus);
  const before = await read(golden.input);
  for (const types of [["memory"], ["memory", "card"]]) {
    const after = await read({ ...golden.input, types, representation });
    assert.deepEqual(after.assembly.items, golden.items);
    assertMemoryParity(after, before);
    assert.deepEqual(after.diagnostics, { ...before.diagnostics, representation });
    assert.deepEqual(decodeSnapshot(after.snapshot), { ...decodeSnapshot(before.snapshot), representation });
  }
  const f = setup();
  f.addCard("unmatched", [4]);
  assertMemoryParity(await f.read(), await f.v1());
});

function assertNoCardParity(actual, expected) {
  assert.equal(expected.assembly.items.length, 4);
  assert.ok(expected.snapshot);
  assert.deepEqual(actual.assembly, expected.assembly);
  const { candidates } = expected.diagnostics;
  const { lexical } = candidates.channels;
  assert.deepEqual(actual.diagnostics, { ...expected.diagnostics, representation,
    candidates: { ...candidates, coverage: { ...candidates.coverage, status: "partial" },
      channels: { ...candidates.channels, lexical: { ...lexical, causes: [...new Set([...lexical.causes, "timeout"])] } } } });
  assert.ok(actual.snapshot);
  assert.deepEqual(decodeSnapshot(actual.snapshot), { ...decodeSnapshot(expected.snapshot), representation });
}

test("compact v2 keeps the v1 memory pack when an empty card lookup crosses the deadline", async () => {
  let elapsed = 0;
  const f = setup(undefined, { monotonicMs: () => elapsed, onLookup: () => { elapsed += 11; } });
  const request = { deadlineMs: 10 };
  const expected = await f.v1(request);
  const actual = await f.read(request);
  assert.equal(f.lookups.length, 1);
  assert.equal(elapsed, 11);
  assertNoCardParity(actual, expected);
});

test("compact v2 keeps the v1 memory pack when linked card hydration crosses the deadline", async () => {
  let elapsed = 0;
  const f = setup(undefined, { monotonicMs: () => elapsed, onCardEvidence: () => { elapsed += 11; } });
  f.addCard("notes", [0]);
  const request = { deadlineMs: 10 };
  const expected = await f.v1(request);
  const actual = await f.read(request);
  assert.equal(elapsed, 11);
  assertNoCardParity(actual, expected);
});

test("compact v2 skips card hydration when the lookup aborts and still signs the memory snapshot", async () => {
  const controller = new AbortController();
  const f = setup(undefined, { onLookup: () => controller.abort() });
  f.addCard("notes", [0]);
  const expected = await f.v1();
  const actual = await f.read({}, { signal: controller.signal });
  assert.equal(f.lookups.length, 1);
  assert.ok(f.hydrations.every(({ types }) => types.every(type => type === "memory")));
  assertNoCardParity(actual, expected);
});

test("compact v2 drops all fitted cards when formatting crosses the deadline", async () => {
  let elapsed = 0;
  const f = setup(undefined, { monotonicMs: () => elapsed, render(value) {
    if (value.items.some(({ body }) => body.startsWith("Second\n"))) elapsed += 11;
    return format(value);
  } });
  f.addCard("first", [0]);
  f.addCard("second", [0], { title: "Second" });
  const request = { deadlineMs: 10 };
  const expected = await f.v1(request);
  const actual = await f.read(request);
  assert.equal(elapsed, 11);
  assertNoCardParity(actual, expected);
});

test("compact v2 keeps v1 memory parity when eligible cards compete for the largest memory pack", async () => {
  const f = setup(golden.corpus, { rank: true });
  f.addCard("notes", [0, 2], { body: "Telescope telescope telescope observations from the original log." });
  for (const budget of [{ maxItems: 1 }, { maxItems: 2, maxTokens: 64 }, { maxItems: 64 }]) {
    const withCards = await f.read({ budget });
    assertMemoryParity(withCards, await f.v1({ budget }));
    assert.equal(cardDetails(withCards).length, 1);
  }
});

test("compact v2 renders a whole short card and an Addendum 38 excerpt for a long card", async () => {
  const f = setup();
  const short = f.addCard("first", [0], { date: Date.UTC(2025, 4, 5, 12, 4, 12) });
  f.addCard("second", [0], { title: "Log", body: "Telescope notes.\n" + "Long inventory line.\n".repeat(300) + "End of log." });
  const result = await f.read();
  const details = cardDetails(result);
  const [whole, excerpt] = details.map(detail => result.assembly.items[result.diagnostics.items.indexOf(detail)]);
  assert.deepEqual(whole, { date: "2025-05-05T12:04Z", body: short.title + "\n" + short.body });
  assert.deepEqual(excerpt, { date: null, body: "Log\nTelescope notes.\n" + "Long inventory line.\n".repeat(15).trimEnd() });
  assert.deepEqual(details[0], {
    ref: { type: "card", scope, id: short.id, revision: 6, bodyRevision: 2 }, linkedFrom: f.ref(0), excerpted: false,
    body: { tokens: tokenCount(whole.body) }, fence: details[0].fence, sources: [],
  });
  assert.match(details[0].fence, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(details[1].excerpted, true);
});

test("compact v2 caps cards at two and attaches each once to its best memory in date order", async () => {
  const corpus = golden.corpus.map((entry, i) => i === 1 ? { ...entry, occurredAt: "2026-01-02T00:00:00Z" } : entry);
  const f = setup(corpus, { rank: true });
  f.addCard("duplicate-link", [2, 0]);
  f.addCard("earlier-date", [1]);
  f.addCard("third-card", [2]);
  const result = await f.read();
  const details = result.diagnostics.items;
  assert.deepEqual(details.map(({ ref }) => ref.id), [
    f.ref(2).id, f.ref(1).id, "earlier-date", f.ref(3).id, f.ref(0).id, "duplicate-link",
  ]);
  for (const card of cardDetails(result)) {
    const best = details[details.indexOf(card) - 1];
    assert.deepEqual(card.linkedFrom, best.ref);
    assert.equal(card.rank, best.rank);
  }
  assert.deepEqual(decodeSnapshot(result.snapshot).refs.filter(([, type]) => type === "card").map(tuple => tuple[2]),
    ["duplicate-link", "earlier-date"]);
  assert.equal(f.calls.filter(([method]) => method === "run").length, 4);
  assert.equal(f.lookups.length, 1);
  assert.equal(f.lookups[0].ids.length, 4);
  assert.deepEqual(f.hydrations.filter(({ tx }) => tx === f.lookups[0].tx).map(({ types }) => types),
    [["card", "card", "card"]]);
  assert.deepEqual(f.hydrations.at(-1).types.toSorted(), ["card", "card", "memory", "memory", "memory", "memory"]);
});

test("compact v2 skips outside-pack, reverse-only and out-of-scope card links", async () => {
  const f = setup();
  f.addCard("outside", [2]);
  f.addCard("reverse", [4], { extraLinks: [{ id: f.ref(0).id }] });
  f.addCard("foreign", [0], { scope: { ...scope, namespace: "project\0other" } });
  assertMemoryParity(await f.read({ budget: { maxItems: 1 } }), await f.v1({ budget: { maxItems: 1 } }));
  assert.deepEqual(f.lookups[0].ids, [f.ref(0).id]);
  assert.deepEqual(cardDetails(await f.read({ budget: { maxItems: 1 } })), []);
});

test("compact v2 skips an oversize card and uses its own token slice for the next card", async () => {
  const f = setup(undefined, { count: text => text.length });
  f.addCard("a-oversize", [0], { body: "x".repeat(3000) });
  f.addCard("b-fits", [0], { body: "y".repeat(2800) });
  f.addCard("c-fits-no-longer", [0], { body: "z".repeat(250) });
  const budget = { maxTokens: 400, maxItems: 1 };
  const result = await f.read({ budget });
  assertMemoryParity(result, await f.v1({ budget }));
  assert.deepEqual(cardDetails(result).map(({ ref }) => ref.id), ["b-fits"]);
});

test("compact v2 skips a card that exceeds the response cap and tries the next linked card", async () => {
  const f = setup(undefined, { render(value) {
    return value.items.some(({ body }) => body.includes("oversize")) ? "字".repeat(22_000) : format(value);
  } });
  f.addCard("a-oversize", [0], { body: "oversize when formatted" });
  f.addCard("b-fits", [0]);
  const result = await f.read();
  assertMemoryParity(result, await f.v1());
  assert.deepEqual(cardDetails(result).map(({ ref }) => ref.id), ["b-fits"]);
});

for (const reason of ["forgotten", "suppressed", "corrected", "stale"]) {
  test(`compact v2 skips a card with a ${reason} source`, async () => {
    const f = setup();
    f.addCard("notes", [0, 4], reason === "stale" ? { stale: [{ memoryId: f.ref(4).id, replacementMemoryId: "new" }] } : {});
    if (reason === "forgotten") f.forget(4);
    if (reason === "suppressed") f.state(4, { status: "suppressed" });
    if (reason === "corrected") f.state(4, { status: "visible", revision: 2, correctedRevisions: [1] });
    assert.deepEqual(cardDetails(await f.read()), []);
  });
}

test("compact v2 skips a card with a withheld message-backed source", async () => {
  const f = setup();
  const sourceMessage = { client: "fixture", sessionId: "archive", messageId: "turn" };
  const { card } = await buildDocumentCard({ id: sourceMessage.messageId, role: "user", content: "The original notes." },
    { scope, client: sourceMessage.client, canonicalSessionKey: sourceMessage.sessionId });
  const stored = f.addCard(card.id, [0], { origin: "router", sourceMessage,
    canonicalSessionKey: sourceMessage.sessionId, sourceWithheld: false });
  assert.equal(cardDetails(await f.read()).length, 1);
  stored.sourceWithheld = true;
  assert.deepEqual(cardDetails(await f.read()), []);
});

test("compact v2 on a legacy store checks all linked revisions with the visibility fence", async () => {
  const f = setup(undefined, { legacy: true });
  f.addCard("legacy", [0, 4]);
  const result = await f.read();
  assert.equal(cardDetails(result).length, 1);
  assert.equal((await f.fetch({ snapshot: result.snapshot })).items.filter(({ type }) => type === "card").length, 1);
  f.forget(4);
  assert.deepEqual(cardDetails(await f.read()), []);
  await assert.rejects(f.fetch({ snapshot: result.snapshot }), { code: "snapshot_stale" });
});

test("compact v2 round-trips a snapshot up to 64 four-tuples and two five-tuples", async () => {
  const corpus = Array.from({ length: 64 }, (_, i) => ({ body: "Telescope observation " + i }));
  const f = setup(corpus, { withReceipts: false });
  f.addCard("first", [0]);
  f.addCard("second", [1]);
  const result = await f.read();
  const payload = decodeSnapshot(result.snapshot);
  assert.equal(payload.representation, representation);
  assert.deepEqual(payload.generations, [{ memory: 1, card: 2, lineage: "current" }]);
  assert.equal(payload.refs.filter(tuple => tuple[1] === "memory" && tuple.length === 4).length, 64);
  assert.equal(payload.refs.filter(tuple => tuple[1] === "card" && tuple.length === 5).length, 2);
  const fetched = await f.fetch({ snapshot: result.snapshot, representation });
  assert.equal(fetched.snapshot, result.snapshot);
  assert.deepEqual(fetched.items.map(({ ref }) => ref.id), payload.refs.map(tuple => tuple[2]));
});

test("compact v2 fetch after a linked source forget never returns the card", async () => {
  const f = setup();
  f.addCard("notes", [0, 4]);
  const result = await f.read();
  assert.equal(cardDetails(result).length, 1);
  f.forget(4);
  await assert.rejects(f.fetch({ snapshot: result.snapshot }), { code: "snapshot_stale" });
});

test("compact v2 rechecks the selected card after its source is forgotten during packing", async () => {
  const f = setup(undefined, { render(value) {
    if (value.items.some(({ body }) => body.startsWith("Document\n"))) f.forget(4);
    return format(value);
  } });
  f.addCard("notes", [0, 4]);
  await assert.rejects(f.read(), { code: "snapshot_stale" });
});

test("compact v2 fetch rejects a changed card or body revision", async () => {
  for (const key of ["revision", "bodyRevision"]) {
    const f = setup();
    const card = f.addCard("notes", [0]);
    const { snapshot } = await f.read();
    assert.ok(snapshot);
    card[key]++;
    await assert.rejects(f.fetch({ snapshot }), { code: "snapshot_stale" });
  }
});

test("compact snapshots reject cross-representation replay and a signed v1 card tuple", async () => {
  const f = setup();
  f.addCard("notes", [0]);
  const v1 = await f.v1(), linked = await f.read();
  await assert.rejects(f.fetch({ snapshot: v1.snapshot, representation }), { code: "snapshot_stale" });
  await assert.rejects(f.fetch({ snapshot: linked.snapshot, representation: input.representation }), { code: "snapshot_stale" });
  const payload = { ...decodeSnapshot(linked.snapshot), representation: input.representation };
  const invalid = await readTokenSigner(identity).encode("snapshot", payload);
  await assert.rejects(f.fetch({ snapshot: invalid, representation: input.representation }), { code: "snapshot_stale" });
});

test("compact v2 with no lookup port or without requesting cards equals v1", async () => {
  for (const port of [false, true]) {
    const f = setup(undefined, { port });
    f.addCard("notes", [0]);
    const result = await f.read(port ? { types: ["memory"] } : {});
    assertMemoryParity(result, await f.v1());
    assert.equal(cardDetails(result).length, 0);
    assert.deepEqual(f.lookups, []);
  }
});
