import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fetchForAssembly } from "../src/service/context-read-assembly-evidence.mjs";
import { findCandidatesMethod } from "../src/service/context-read-find.mjs";
import { readContextMethod } from "../src/service/context-read.mjs";
import { hostedScope as scope, memory, serviceFake } from "./helpers/service-fake.mjs";

const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const input = { query: "petrel", intent: "current", deadlineMs: 1000 };
const target = { model: "fixture", dimensions: 1 };
const lexicalMemory = memory("lexical-memory", { text: "A petrel returns to the coast." });
const semanticMemory = memory("semantic-memory", { text: "The seabird dives for fish." });
const lexicalCard = { type: "card", scope, id: "lexical-card", revision: 1, bodyRevision: 1 };
const semanticCard = { ...lexicalCard, id: "semantic-card" };
const memoryRef = ({ id, revision }) => ({ type: "memory", scope, id, revision });
const lexicalRefs = { memory: memoryRef(lexicalMemory), card: lexicalCard };
const memories = new Map([lexicalMemory, semanticMemory].map(row => [row.id, row]));
const maintenance = { available: true, state: "ready", buildState: "ready", reason: null, progress: null };

// The injected monotonic clock drives deadlines, including during runner stalls.
mock.method(AbortSignal, "timeout", () => new AbortController().signal);

function fixture(storedVectors = true, waitForProbe) {
  let now = 0;
  const clock = { nowMs: () => 0, monotonicMs: () => now };
  const timers = new Map();
  const scheduleProbeWait = (callback, delayMs) => {
    timers.set(callback, now + delayMs);
    return () => timers.delete(callback);
  };
  const advanceTo = time => {
    now = time;
    for (const [callback, due] of timers) {
      if (due <= now) callback();
    }
  };
  const { storage, hooks } = serviceFake({ rows: [...memories.values()], recall: true, semantic: true });
  hooks.vectorDistance = ({ id }) => id === semanticMemory.id ? 0 : undefined;
  Object.assign(storage.capabilities, { contextRead: true, documentCards: true });
  storage.documentCards = {
    async visibilityInputs(_tx, requestedScope, refs) {
      return refs.map(({ id }) => ({ card: { id, scope, origin: "manual", title: "Observations", body: "At sea",
        sourceMemories: [], sourceMessage: null }, requestedScope, memoryStates: new Map(), textFacts: [] }));
    },
  };
  const prepareLexical = mock.fn(async () => {
    // Let the read transaction begin before simulating a synchronous commit.
    await nextTurn();
    now += 400;
    return maintenance;
  });
  storage.contextRead = {
    maintenanceAvailable: true,
    async identity() {
      return { storeId: "fixture", cursorKey: new TextEncoder().encode("fixture signing material") };
    },
    prepareLexical,
    async observeIndex() {
      return { indexState: "current", ready: true, maintenance,
        byType: { memory: { eligible: 2, indexed: 2 }, card: { eligible: 2, indexed: 2 } } };
    },
    async lexical(_tx, _readSet, { types }) {
      return { matched: types.length, rows: types.map(type => ({ ref: lexicalRefs[type], score: 1 })) };
    },
    async snapshotState() { return [{ memory: 1, card: 1 }]; },
    async evidence(_tx, _readSet, refs) {
      return refs.map(ref => {
        const { text, kind, origin, confidence } = memories.get(ref.id);
        return { type: "memory", ref, text, metadata: { state: "active", reviewState: "none",
          filing: { status: "unfiled" }, kind, origin, confidence }, qualification: null,
        sourceAccess: "available", receipts: [], receiptCoverage: { status: "complete", included: 0, omitted: 0 } };
      });
    },
    async cardVectorsStoredForTarget(_tx, _readSet, { deadlineAtMs }) {
      await nextTurn();
      await waitForProbe?.();
      return storedVectors && now < deadlineAtMs;
    },
    async memoryVectorsStoredForTarget(_tx, _readSet, { deadlineAtMs }) {
      const started = now;
      const slice = Math.min(250, Math.max(0, deadlineAtMs - started) / 3);
      await nextTurn();
      await waitForProbe?.();
      return storedVectors && now < started + slice;
    },
    async cardVector() {
      return { rows: [{ ref: semanticCard, distance: 0 }], coverage: { eligible: 1, embedded: 1, complete: true } };
    },
  };
  const embedQuery = mock.fn(async () => ({ model: target.model, vector: Float32Array.of(1) }));
  const { findCandidates, findForAssembly, startAssemblyEmbedding } = findCandidatesMethod({ storage, clock,
    embedQuery: { embedQuery }, memoryQueryTarget: target, cardQueryTarget: target, scheduleProbeWait });
  const readContext = readContextMethod({ storage, clock, find: findForAssembly, startEmbedding: startAssemblyEmbedding,
    fetch: fetchForAssembly(storage), counter: { count: text => Math.ceil(Buffer.byteLength(text) / 8) },
    format: JSON.stringify });
  return { findCandidates, readContext, embedQuery, prepareLexical, advanceTo, timers };
}

function assertSemantic(f, { channels, items }, semanticId) {
  assert.equal(f.embedQuery.mock.callCount(), 1, "query embedding calls");
  assert.equal(channels.semantic.state, "ready");
  assert.ok(items.some(({ ref }) => ref.id === semanticId), "includes the vector-only row");
  assert.equal(f.prepareLexical.mock.callCount(), 1, "lexical maintenance calls");
  assert.equal(f.timers.size, 0, "probe wait timer cleared");
}

test("card-only find checks stored vectors before lexical maintenance", async () => {
  const f = fixture();
  const result = await f.findCandidates(readSet, { ...input, types: ["card"] });
  assertSemantic(f, result, semanticCard.id);
});

test("memory-only find checks stored vectors before lexical maintenance", async () => {
  const f = fixture();
  const result = await f.findCandidates(readSet, { ...input, types: ["memory"] });
  assertSemantic(f, result, semanticMemory.id);
});

test("memory-only assembly checks stored vectors before lexical maintenance", async () => {
  const f = fixture();
  const { assembly, diagnostics } = await f.readContext(readSet, { ...input, types: ["memory"],
    representation: "memory-compact-v1", raw: false });
  assertSemantic(f, { channels: diagnostics.candidates.channels, items: diagnostics.items }, semanticMemory.id);
  assert.ok(assembly.items.some(({ body }) => body === semanticMemory.text), "assembles the vector-only row");
});

test("mixed find checks stored vectors before lexical maintenance", async () => {
  const f = fixture();
  const result = await f.findCandidates(readSet, { ...input, types: ["memory", "card"] });
  assertSemantic(f, result, semanticMemory.id);
});

test("mixed find with no stored vectors returns lexical results without embedding", async () => {
  const f = fixture(false);
  const { channels, items } = await f.findCandidates(readSet, { ...input, types: ["memory", "card"] });
  assert.equal(f.embedQuery.mock.callCount(), 0, "query embedding calls");
  assert.equal(channels.lexical.state, "ready");
  assert.notEqual(channels.semantic.state, "ready");
  assert.deepEqual(items.map(({ ref }) => ref.id).sort(), [lexicalCard.id, lexicalMemory.id]);
  assert.equal(f.prepareLexical.mock.callCount(), 1, "lexical maintenance calls");
});

const singleTypeReads = [
  ["card-only find", 1000, 1000 / 6, (f, deadlineMs) => f.findCandidates(readSet, { ...input, deadlineMs, types: ["card"] }),
    lexicalCard.id],
  ["memory-only find", 3000, 250, (f, deadlineMs) => f.findCandidates(readSet, { ...input, deadlineMs, types: ["memory"] }),
    lexicalMemory.id],
  ["memory-only assembly", 1000, 1000 / 6, async (f, deadlineMs) => {
    const { assembly, diagnostics } = await f.readContext(readSet, { ...input, deadlineMs, types: ["memory"],
      representation: "memory-compact-v1", raw: false });
    return { channels: diagnostics.candidates.channels, items: diagnostics.items, assembly };
  }, lexicalMemory.id],
];

for (const [name, deadlineMs, cap, read, lexicalId] of singleTypeReads) {
  test(`${name} starts lexical maintenance at the stored-vector wait cap`, async () => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const f = fixture(true, () => {
      started.resolve();
      return release.promise;
    });
    const result = read(f, deadlineMs);
    try {
      await started.promise;
      f.advanceTo(cap - 1);
      await nextTurn();
      assert.equal(f.prepareLexical.mock.callCount(), 0, "lexical maintenance before the cap");
      f.advanceTo(cap);
      await nextTurn();
      assert.equal(f.prepareLexical.mock.callCount(), 1, "lexical maintenance at the cap with the check still pending");
      assert.equal(f.timers.size, 0, "probe wait timer cleared");
    } finally {
      release.resolve();
      await result;
    }
  });

  test(`${name} with no stored vectors returns lexical results without embedding`, async () => {
    const f = fixture(false);
    const { channels, items, assembly } = await read(f, input.deadlineMs);
    assert.equal(f.embedQuery.mock.callCount(), 0, "query embedding calls");
    assert.deepEqual(items.map(({ ref }) => ref.id), [lexicalId]);
    assert.equal(channels.lexical.state, "ready");
    assert.deepEqual(channels.semantic, { state: "unavailable", causes: ["unavailable"] });
    if (assembly) assert.deepEqual(assembly.items.map(({ body }) => body), [lexicalMemory.text]);
  });
}
