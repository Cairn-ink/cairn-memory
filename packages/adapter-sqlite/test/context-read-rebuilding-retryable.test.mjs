import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { CoreError } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { findCandidatesMethod } from "../../core/src/service/context-read-find.mjs";
// The source Find method recognizes only its own error class. An installed
// package copy of Core has a different class, so inject the source one.
import { CoreError as SourceCoreError } from "../../core/src/errors.mjs";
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

async function fixture(t, semanticRetrieval = false) {
  const workspace = createTestWorkspace(t);
  let tick, now = 0;
  const adapter = await openSqliteAdapter(join(workspace.path, "store.db"), {
    capabilities: { contextRead: true, documentCards: true, semanticRetrieval },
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
  const clock = assemblyClock(() => now);
  const makeService = (uow = adapter.uow) => createMemoryService({
    storage: { ...adapter, contextRead, uow }, clock, config: {},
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
  return { adapter, store, contextRead, service: makeService(), makeService, clock, observe, insert, partial, beginReplacement,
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

async function stopBeforeCommit(t, method, stop) {
  const f = await fixture(t);
  await f.beginReplacement();
  const caller = new AbortController();
  let stoppedBeforeCommit = false;
  const uow = {
    ...f.adapter.uow,
    run(owner, options, fn) {
      return f.adapter.uow.run(owner, options, async tx => {
        const result = await fn(tx);
        if (options.readOnly && result?.code === "index_unavailable") {
          // The Find callback has returned its refusal. SQLite still has to commit.
          stop(f, caller);
          stoppedBeforeCommit = true;
        }
        return result;
      });
    },
  };
  await refuses(f.makeService(uow)[method](readSet, request, { signal: caller.signal }), false, { baseSequence: 1 });
  assert.equal(stoppedBeforeCommit, true);
}

test("Find stays non-retryable when the caller aborts before the refusal commits", async t => {
  await stopBeforeCommit(t, "findCandidates", (_, caller) => caller.abort());
});

test("Find stays non-retryable when the deadline is reached before the refusal commits", async t => {
  await stopBeforeCommit(t, "findCandidates", f => f.expire());
});

test("Context Read stays non-retryable when the caller aborts before the refusal commits", async t => {
  await stopBeforeCommit(t, "readContext", (_, caller) => caller.abort());
});

for (const method of ["findCandidates", "findForAssembly"]) {
  test(`${method} clears an abort queued from the last in-transaction liveness sample`, async t => {
    const f = await fixture(t);
    await f.beginReplacement();
    const caller = new AbortController();
    const readClock = f.clock.monotonicMs;
    let samples = 0;
    f.contextRead.observeIndex = async (...args) => {
      const observed = await f.store.observeIndex(...args);
      assert.equal(observed.memoryReplacementInProgress, true);
      f.clock.monotonicMs = () => {
        // The unready branch samples once for diagnostics and once for retryability.
        if (++samples === 2) {
          f.clock.monotonicMs = readClock;
          queueMicrotask(() => caller.abort());
        }
        return readClock();
      };
      return observed;
    };
    const uow = {
      ...f.adapter.uow,
      run(owner, options, fn) {
        return f.adapter.uow.run(owner, options, async tx => {
          const result = await fn(tx);
          assert.equal(result.retryable, true);
          assert.equal(caller.signal.aborted, true);
          return result;
        });
      },
    };
    const find = findCandidatesMethod({ storage: { ...f.adapter, contextRead: f.contextRead, uow }, clock: f.clock });
    await refuses(find[method](readSet, request, { signal: caller.signal }), false, { baseSequence: 1 });
    assert.equal(samples, 2);
  });
}

async function stopAfterFindSample(t, stop) {
  const f = await fixture(t);
  await f.beginReplacement();
  const caller = new AbortController();
  const readClock = f.clock.monotonicMs;
  let sampleStack;
  let stopped = false;
  const uow = {
    ...f.adapter.uow,
    run(owner, options, fn) {
      return f.adapter.uow.run(owner, options, async tx => {
        const result = await fn(tx);
        if (options.readOnly && result?.retryable === true) {
          f.clock.monotonicMs = () => {
            f.clock.monotonicMs = readClock;
            const sampled = readClock();
            sampleStack = new Error().stack;
            queueMicrotask(() => {
              stop(f, caller);
              stopped = true;
            });
            return sampled;
          };
        }
        return result;
      });
    },
  };
  await refuses(f.makeService(uow).readContext(readSet, request, { signal: caller.signal }), false, { baseSequence: 1 });
  assert.equal(stopped, true);
  assert.match(sampleStack, /\bat (?:\w+\.)?findForAssembly\b/u);
}

test("Context Read clears an abort queued after Find's last live sample", async t => {
  await stopAfterFindSample(t, (_, caller) => caller.abort());
});

test("Context Read clears a deadline crossing queued after Find's last live sample", async t => {
  await stopAfterFindSample(t, f => f.expire());
});

async function failedRepreparation(t, { abort = false } = {}) {
  const f = await fixture(t, true);
  const caller = new AbortController();
  // The transaction hook controls embedding completion without a wall-clock timeout.
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  await f.insert(0, 32);
  await f.store.prepareLexical(readSet, memory, {});
  assert.equal((await f.observe(memory)).ready, true);

  let preparations = 0;
  let observedReplacement = false;
  let continuationDiagnostics;
  let expectedDiagnostics;
  f.contextRead.prepareLexical = async (...args) => {
    if (++preparations === 1) return f.store.prepareLexical(...args);
    assert.equal(observedReplacement, true);
    if (abort) {
      caller.abort();
      // Failed preparation returns the earlier refusal. With a fixed clock,
      // the failed attempt also contributes zero to the maintenance timing.
      expectedDiagnostics = structuredClone(continuationDiagnostics);
    }
    throw new SourceCoreError("index_unavailable");
  };
  f.contextRead.observeIndex = async (...args) => {
    const observed = await f.store.observeIndex(...args);
    observedReplacement = observed.memoryReplacementInProgress === true;
    return observed;
  };
  f.contextRead.memoryVectorsStoredForTarget = async () => true;
  const target = { model: "fixture", dimensions: 1 };
  const embedding = Promise.withResolvers();
  const uow = {
    ...f.adapter.uow,
    async run(...args) {
      const result = await f.adapter.uow.run(...args);
      if (result?.embed === true) {
        // The lexical snapshot has committed, so the write can change its fence.
        await f.insert(32, 33);
        await f.partial();
        embedding.resolve({ model: target.model, vector: new Float32Array([1]) });
      }
      if (result?.code === "index_unavailable") continuationDiagnostics = result.diagnostics;
      return result;
    },
  };
  const { findCandidates } = findCandidatesMethod({
    storage: { ...f.adapter, contextRead: f.contextRead, uow }, clock: f.clock,
    memoryQueryTarget: target, embedQuery: { embedQuery: () => embedding.promise },
  });
  try {
    await assert.rejects(findCandidates(readSet, { ...request, semantic: true, deadlineMs: 5000 },
      { signal: caller.signal }), error => {
      assert.equal(error.code, "index_unavailable");
      assert.equal(error.diagnostics.coverage.maintenance.progress.baseSequence, 1);
      assert.equal(error.retryable, false);
      if (abort) assert.deepEqual(error.diagnostics, expectedDiagnostics);
      return true;
    });
    assert.equal(preparations, 2);
  } finally {
    embedding.resolve();
  }
}

test("semantic Find stays non-retryable when preparing the observed replacement fails", async t => {
  await failedRepreparation(t);
});

test("semantic Find preserves refusal diagnostics if stopped during failed re-preparation", async t => {
  await failedRepreparation(t, { abort: true });
});
