import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { CoreError } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createTestWorkspace } from "../../../tools/testing/workspace.mjs";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { sha256 } from "./storage-fixtures.mjs";

const owner = "reader";
const scope = { owner, namespace: null };
const readSet = { owner, namespaces: [null], accessGenerations: [1] };
const memory = { types: ["memory"], intent: "current" };
const card = { types: ["card"], intent: "current" };
const request = { ...memory, query: "sandpiper", semantic: false, deadlineMs: 100 };
const source = { kind: "mcp", client: null, sessionId: null };

async function fixture(t) {
  const workspace = createTestWorkspace(t);
  let tick, now = 0;
  const adapter = await openSqliteAdapter(join(workspace.path, "store.db"), {
    capabilities: { contextRead: true, documentCards: true },
    monotonicMs: () => tick === undefined ? 0 : tick++,
  });
  workspace.defer(() => adapter.close());
  const store = adapter.contextRead;
  async function partial(set = readSet, selection = memory, options = {}) {
    tick = 0;
    try {
      const metrics = await store.prepareLexical(set, selection, { ...options, deadlineAtMs: 8 });
      assert.ok(metrics.canonicalRows > 0);
      return metrics;
    } finally {
      tick = undefined;
    }
  }
  const contextRead = { ...store, prepareLexical: partial };
  const observe = selection => adapter.uow.run(owner, { readOnly: true }, tx =>
    store.observeIndex(tx, readSet, selection));
  const service = createMemoryService({
    storage: { ...adapter, contextRead }, clock: assemblyClock(() => now), config: {},
    model: null, embedder: null, gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
  });
  async function insert(start, end) {
    await adapter.uow.run(owner, { pauseLock: true }, async tx => {
      for (let i = start; i < end; i++) {
        const text = `sandpiper observation ${i}`;
        await adapter.memories.insert(tx, scope, { kind: "fact", origin: "explicit", confidence: 1,
          text, textHash: "sha256:" + sha256(text), embedding: null, source }, [], i + 1);
      }
    });
  }
  async function beginReplacement() {
    await insert(0, 32);
    await store.prepareLexical(readSet, memory, {});
    assert.equal((await observe(memory)).ready, true);
    await insert(32, 33);
    await partial();
    const { ready, maintenance } = await observe(memory);
    assert.equal(ready, false);
    assert.equal(maintenance.progress.baseSequence, 1);
  }
  return { adapter, store, contextRead, service, observe, insert, partial, beginReplacement,
    expire: () => { now = request.deadlineMs; } };
}

async function refuses(promise, retryable, { baseSequence, timedOut } = {}) {
  await assert.rejects(promise, error => {
    assert.equal(error.code, "index_unavailable");
    if (baseSequence !== undefined) {
      assert.equal(error.diagnostics.coverage.maintenance.buildState, "rebuilding");
      assert.equal(error.diagnostics.coverage.maintenance.progress.baseSequence, baseSequence);
    }
    if (timedOut) assert.equal(error.diagnostics.coverage.stops.deadline, true);
    assert.equal(error.retryable, retryable);
    return true;
  });
}

test("Find and Context Read mark a published memory replacement retryable until it finishes", async t => {
  const f = await fixture(t);
  await f.beginReplacement();
  await refuses(f.service.findCandidates(readSet, request), true, { baseSequence: 1 });
  await refuses(f.service.readContext(readSet, request), true, { baseSequence: 1 });
  f.contextRead.prepareLexical = f.store.prepareLexical;
  await f.store.prepareLexical(readSet, memory, {});
  assert.equal((await f.observe(memory)).ready, true);
  assert.ok((await f.service.findCandidates(readSet, request)).items.length > 0);
  assert.ok((await f.service.readContext(readSet, request)).assembly.items.length > 0);
});

test("a first memory build remains non-retryable", async t => {
  const f = await fixture(t);
  await f.insert(0, 32);
  await f.partial();
  await refuses(f.service.findCandidates(readSet, request), false, { baseSequence: 0 });
});

test("an unpublished replacement on an obsolete fence remains non-retryable", async t => {
  const f = await fixture(t);
  await f.beginReplacement();
  f.contextRead.prepareLexical = async (...args) => {
    const result = await f.partial(...args);
    // A write commits between the request's preparation and its read transaction.
    await f.insert(33, 34);
    return result;
  };
  await refuses(f.service.findCandidates(readSet, request), false, { baseSequence: 1 });
});

test("a replacement observed at the deadline remains non-retryable", async t => {
  const f = await fixture(t);
  await f.beginReplacement();
  f.contextRead.observeIndex = async (...args) => {
    const observed = await f.store.observeIndex(...args);
    assert.equal(observed.ready, false);
    f.expire();
    return observed;
  };
  await refuses(f.service.findCandidates(readSet, request), false, { baseSequence: 1, timedOut: true });
});

test("an unavailable lexical search remains non-retryable", async t => {
  const f = await fixture(t);
  f.contextRead.prepareLexical = f.store.prepareLexical;
  await f.insert(0, 1);
  f.contextRead.lexical = async () => { throw new CoreError("index_unavailable"); };
  await refuses(f.service.findCandidates(readSet, request), false);
});

test("a pending card projection alone does not refuse a cards-only Find", async t => {
  const f = await fixture(t);
  await f.store.prepareLexical(readSet, card, {});
  const title = "Sandpiper";
  await f.adapter.uow.run(owner, { pauseLock: true }, tx => f.adapter.documentCards.put(tx, scope, {
    id: "observations", scope, origin: "manual", title, body: title, contentHash: sha256(title),
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
  }));
  f.contextRead.prepareLexical = async () => ({});
  const observed = await f.observe(card);
  assert.equal(observed.ready, true);
  assert.equal(observed.cardPending, true);
  const found = await f.service.findCandidates(readSet, { ...request, ...card });
  assert.equal(found.channels.lexical.state, "ready");
  assert.deepEqual(found.channels.lexical.causes, ["card_index_rebuilding"]);
});
