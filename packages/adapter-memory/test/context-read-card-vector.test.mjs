import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES, runCase } from "@cairn-ink/conformance";
import { cardVectorPayloadSamples, checkCardVectorDispatch, checkWithheldCardVectorRow, contextReadCardVectorCursorCases,
  contextReadCardVectorDispatchCase }
  from "@cairn-ink/conformance/context-read-card-vector";
import { coreDigest } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { createContextReadStore } from "../src/context-read.mjs";
import { createCardEmbeddingEraser, createCardEmbeddingWithholding, createDocumentCardStore } from "../src/document-cards.mjs";
import { createFactMatcher } from "../src/fact-match.mjs";
import { createMemoryAdapter } from "../src/index.mjs";
import { createFactStore } from "../src/privacy.mjs";
import { createCardVisibilityInputs, createRetrievalPorts } from "../src/retrieval.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

const factory = {
  name: "memory-context-card-vector",
  async open({ capabilities }) {
    const adapter = createMemoryAdapter({ capabilities });
    assert.equal(typeof adapter.contextRead?.cardVector, "function");
    return {
      adapter, harness: adapter.harness, nativeErrorMap: adapter.nativeErrorMap,
      busyNativeCodes: [], embeddingDimensions: null, sessionRefs: "plain", async close() {},
    };
  },
};

const cases = CASES.filter(({ id }) => id.startsWith("T-CONTEXT-CARD-VECTOR-"));
assert.equal(cases.length, 5);
for (const candidate of [...cases, contextReadCardVectorDispatchCase, ...contextReadCardVectorCursorCases]) {
  test(`${candidate.id} ${candidate.title}`, async () => {
    assert.equal(await runCase(factory, candidate), null);
  });
}

const scope = { owner: "fixture-owner", namespace: null };
const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const model = "fixture";
const vector = Float32Array.of(1, 0);

function card(id) {
  return { id, scope, origin: "manual", title: "Notebook", body: "The petrel patrols the coast.",
    contentHash: id, date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
}

test("the card vector port orders by distance, newest write, and descending UTF-8 ID before depth", async () => {
  let now = 1;
  const adapter = createMemoryAdapter({ now: () => now, capabilities: {
    contextRead: true, documentCards: true, documentCardSearch: true, semanticRetrieval: true,
  } });
  const put = (id, vector) => adapter.uow.run(scope.owner, { pauseLock: true }, tx =>
    adapter.documentCards.put(tx, scope, card(id), { model, vector }));
  await put("nearest", vector);
  await put("older", [0, 1]);
  now = 2;
  await put("\uE000", [0, 1]);
  await put("\u{10000}", [0, 1]);
  const result = await adapter.uow.run(scope.owner, { readOnly: true }, tx =>
    adapter.contextRead.cardVector(tx, set, vector, model, 3, {}));
  assert.deepEqual(result, {
    rows: [["nearest", 0], ["\u{10000}", 1], ["\uE000", 1]].map(([id, distance]) => ({
      ref: { type: "card", scope, id, revision: 1, bodyRevision: 1 }, distance,
    })),
    coverage: { eligible: 4, embedded: 4, complete: true },
  });
});

function cardStorage() {
  const now = () => 1;
  const work = createUnitOfWork({}, now, false);
  const matchFacts = createFactMatcher(false);
  const keys = { async userKey() { return null; } };
  const { cardVisibilityInput, amendmentWithheld } = createCardVisibilityInputs(matchFacts, keys);
  const readWithholding = createCardEmbeddingWithholding(matchFacts, keys, false);
  const cards = createDocumentCardStore(work.port, now, cardVisibilityInput, amendmentWithheld, true, readWithholding);
  const contextRead = createContextReadStore(work, matchFacts, async () => [], readWithholding, undefined, cards);
  const { seedFact } = createFactStore(work.port, work.runSeed, { now }, matchFacts, undefined,
    createCardEmbeddingEraser(readWithholding));
  return { work, matchFacts, cards, contextRead, seedFact };
}

for (const sample of cardVectorPayloadSamples) {
  test(`excludes an injected vector after forgetting ${sample.name}`, async () => {
    const { work, cards, contextRead, seedFact } = cardStorage();
    const source = { client: "fixture", sessionId: "source", messageId: "turn" };
    const record = { ...card("notes"), body: sample.body,
      sentences: sample.passageEnd === undefined ? [] : [{ start: 0, end: sample.passageEnd, source }] };
    await work.uow.run(scope.owner, { pauseLock: true }, tx => cards.put(tx, scope, record, { model, vector }));
    const entry = state => state.documentCards.get(scope.namespace).get(record.id);
    const stored = await work.uow.run(scope.owner, { readOnly: true }, tx =>
      work.port(tx, scope, false, state => structuredClone(entry(state).embedding)));
    await seedFact(scope.owner, { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "forget-payload",
      text: { digests: [await coreDigest(sample.text(record))] } });
    await work.uow.run(scope.owner, {}, tx => work.port(tx, scope, true, state => {
      entry(state).embedding = stored;
    }));
    await checkWithheldCardVectorRow({ uow: work.uow, contextRead }, scope, { model, vector });
  });
}

test("when retained, an embedding with the wrong hash, text version, or dimensions is unusable", async () => {
  const { work, cards, contextRead } = cardStorage();
  const candidates = ["broken-hash", "old-version", "wrong-dimensions", "current"];
  for (const id of candidates) {
    await work.uow.run(scope.owner, { pauseLock: true }, tx => cards.put(tx, scope, card(id),
      { model, vector: id === "wrong-dimensions" ? [1, 0, 0] : vector }));
  }
  await work.uow.run(scope.owner, {}, tx => work.port(tx, scope, true, (state) => {
    const entries = state.documentCards.get(scope.namespace);
    entries.get("broken-hash").card.contentHash = "new-hash";
    entries.get("old-version").embedding.textVersion--;
  }));
  const result = await work.uow.run(scope.owner, { readOnly: true }, tx =>
    contextRead.cardVector(tx, set, vector, model, 4, {}));
  assert.deepEqual(result.coverage, { eligible: 4, embedded: 1, complete: false });
  assert.deepEqual(result.rows.map(({ ref }) => ref.id), ["current"]);
});

for (const [name, change] of [
  ["stale content hash", entry => { entry.embedding.contentHash = "old-hash"; }],
  ["old text version", entry => { entry.embedding.textVersion--; }],
  ["non-active card", entry => { entry.card = null; }],
  ["usable vector", null],
]) {
  test(`card query dispatch with one stored row (${name})`, async () => {
    const adapter = createMemoryAdapter({ capabilities: {
      contextRead: true, documentCards: true, documentCardSearch: true, semanticRetrieval: true, fingerprintKey: true,
    } });
    const { work, matchFacts, cards, contextRead } = cardStorage();
    const { vector: memoryVector } = createRetrievalPorts(work.port, adapter.capabilities, matchFacts);
    const record = { ...card("notes"), title: "Notes" };
    await work.uow.run(scope.owner, { pauseLock: true }, async tx => {
      await cards.put(tx, scope, record, { model, vector });
      // Normal writes remove or reject these retained rows.
      if (change) await work.port(tx, scope, true, state => change(state.documentCards.get(scope.namespace).get(record.id)));
    });
    await checkCardVectorDispatch({ ...adapter, uow: work.uow, documentCards: cards, contextRead, vector: memoryVector },
      scope, { model, vector }, change ? 0 : 1);
  });
}

test("automatic card retrieval and cursors work without a memory vector port", async () => {
  const adapter = createMemoryAdapter({ capabilities: {
    contextRead: true, documentCards: true, documentCardSearch: true, semanticRetrieval: true,
  } });
  const { vector: memoryVector, ...storage } = adapter;
  assert.ok(memoryVector);
  let calls = 0;
  const { findCandidates } = createMemoryService({
    storage, config: {}, tokens: { countTokens: () => 0 }, gate: { async assertOpen() {} },
    clock: { nowMs: Date.now, monotonicMs: () => performance.now(), async sha256Hex() {}, async hmacHex() {} },
    embedQuery: { async embedQuery() { calls++; return { model, vector }; } },
  });
  const input = { query: "seabird", types: ["card"], intent: "current", limit: 1 };
  const zero = await findCandidates(set, input);
  assert.equal(zero.channels.semantic.state, "disabled");
  assert.equal(zero.trace.requested, "lexical");
  assert.equal(calls, 0);
  for (const id of ["first", "second"]) {
    await adapter.uow.run(scope.owner, { pauseLock: true },
      tx => adapter.documentCards.put(tx, scope, card(id), { model, vector }));
  }
  const first = await findCandidates(set, input);
  assert.equal(first.trace.requested, "hybrid");
  assert.ok(first.nextCursor);
  const second = await findCandidates(set, { ...input, cursor: first.nextCursor });
  assert.deepEqual(second.items.map(({ ref }) => ref.id), ["second"]);
  assert.equal(calls, 2);
});
