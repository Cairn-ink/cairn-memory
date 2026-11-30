import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CoreError } from "../src/errors.mjs";
import { createMemoryService } from "../src/service/index.mjs";
import { serviceFake } from "./helpers/service-fake.mjs";

const adapterImports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(adapterImports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
} finally {
  resolver.deregister();
}

const scope = { owner: "owner", namespace: null };
const query = "cedar";
const kinds = ["memory", "raw", "card"];
const options = { kinds, limit: 1 };
const embedding = { model: "fixture-model", vector: Float32Array.of(1, 0) };
const sha256 = text => createHash("sha256").update(text).digest("hex");
const skipped = { status: "skipped", ms: 0, tx: 0 };

async function fixture({ rawFails = false, storagePorts = value => value, onGate, onEmbed } = {}) {
  const adapter = createMemoryAdapter({
    documentCardSearch: true,
    capabilities: {
      fingerprintKey: true, documentCards: true, rawArchive: true, inspect: true, semanticRetrieval: true,
    },
  });
  for (let i = 0; i < 2; i++) {
    const text = `Cedar cabinet specimen ${i}`;
    const at = 100 + i;
    await adapter.uow.run(scope.owner, {}, async tx => {
      await adapter.memories.insert(tx, scope, {
        kind: "fact", origin: "explicit", text, textHash: "sha256:" + sha256(text),
        confidence: 1, source: { kind: "mcp", client: "fixture", sessionId: null }, embedding,
      }, [], at);
      await adapter.documentCards.put(tx, scope, {
        id: `card-${i}`, scope, origin: "manual", title: "Cedar", body: text, date: at,
        contentHash: sha256(text), sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
      });
      const { archived } = await adapter.raw.archive(tx, {
        scope, client: "fixture", sessionId: `source-${i}`, eventId: `event-${i}`, payloadDigest: sha256(text),
      }, [{ id: `message-${i}`, role: "user", occurredAtMs: at, content: text }]);
      assert.equal(archived, 1);
    });
  }

  let ms = 0;
  let embeds = 0;
  let failEmbed = false;
  const transactions = [];
  const indices = new WeakMap();
  const mark = (tx, phase) => {
    assert.ok(indices.has(tx), "port call belongs to a counted transaction");
    const index = indices.get(tx);
    assert.ok(transactions[index] === null || transactions[index] === phase);
    transactions[index] = phase;
  };
  const trace = (port, method, phase) => (tx, ...args) => {
    mark(tx, phase);
    if (phase === "raw" && rawFails) throw new CoreError("index_unavailable");
    return port[method](tx, ...args);
  };
  const storage = storagePorts({
    ...adapter,
    uow: {
      async run(owner, opts, work) {
        assert.deepEqual(opts, { readOnly: true });
        const index = transactions.push(null) - 1;
        try {
          return await adapter.uow.run(owner, opts, tx => {
            indices.set(tx, index);
            return work(tx);
          });
        } finally {
          ms += 3;
        }
      },
    },
    lexical: { ...adapter.lexical, lexical: trace(adapter.lexical, "lexical", "memory") },
    recent: { ...adapter.recent, recent: trace(adapter.recent, "recent", "memory") },
    inspect: { ...adapter.inspect, identity: trace(adapter.inspect, "identity", "identity") },
    raw: { ...adapter.raw, raw: trace(adapter.raw, "raw", "raw") },
    documentCardCandidates: {
      ...adapter.documentCardCandidates, lexical: trace(adapter.documentCardCandidates, "lexical", "card"),
    },
    fence: {
      ...adapter.fence,
      assertVisible: trace(adapter.fence, "assertVisible", "delivery"),
      readVisibleRaw: trace(adapter.fence, "readVisibleRaw", "delivery"),
    },
    documentCards: {
      ...adapter.documentCards, get: trace(adapter.documentCards, "get", "delivery"),
    },
  });
  const { deps } = serviceFake();
  const service = findTiming => createMemoryService({
    ...deps, storage, ...(findTiming && { findTiming }),
    clock: { ...deps.clock, monotonicMs: () => ms, sha256Hex: async text => sha256(text) },
    gate: { async assertOpen() { ms += 7; onGate?.(); } },
    embedQuery: {
      embedQuery() {
        ms += 41;
        embeds++;
        if (failEmbed) {
          failEmbed = false;
          throw new CoreError("internal_error");
        }
        onEmbed?.();
        return Promise.resolve(embedding);
      },
    },
  });
  const records = [];
  return {
    service, observed: service(record => records.push(record)), records, transactions,
    embeds: () => embeds, failNextEmbed() { failEmbed = true; },
  };
}

function checkShape(record) {
  assert.deepEqual(Object.keys(record).sort(), [
    "card", "delivery", "embedMs", "gateMs", "memory", "paging", "raw", "totalMs", "version",
  ]);
  assert.equal(record.version, 1);
  assert.equal(typeof record.paging, "boolean");
  for (const kind of kinds) assert.deepEqual(Object.keys(record[kind]).sort(), ["ms", "status", "tx"]);
  assert.deepEqual(Object.keys(record.delivery).sort(), ["ms", "tx"]);
  function walk(value) {
    if (typeof value === "number") assert.ok(Number.isFinite(value) && value >= 0);
    else if (typeof value === "string") assert.ok(["searched", "skipped", "unavailable"].includes(value));
    else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
    else assert.ok(value === null || typeof value === "boolean");
  }
  walk(record);
}

function checkTransactions(record, actual, expected, identityLayer = expected.find(phase => kinds.includes(phase))) {
  assert.deepEqual(actual, expected);
  checkShape(record);
  for (const phase of [...kinds, "delivery"]) {
    assert.equal(record[phase].tx, actual.filter(label => label === phase ||
      (label === "identity" && phase === identityLayer)).length, phase);
  }
}

test("keyed find emits only phase timings and counts all transactions in the original order", async () => {
  const { observed, records, service, transactions, embeds } = await fixture();
  const result = await observed.find(scope, query, options);
  assert.deepEqual([result.memories.length, result.raw.length, result.cards.length], [1, 1, 1]);
  await delay(0);
  assert.equal(records.length, 1);
  assert.equal(embeds(), 1);
  const [record] = records;
  const order = ["memory", "raw", "card", "delivery"];
  checkTransactions(record, transactions.splice(0), order);
  assert.deepEqual(record, {
    version: 1, totalMs: 60, gateMs: 7, embedMs: 41,
    memory: { status: "searched", ms: 51, tx: 1 },
    raw: { status: "searched", ms: 3, tx: 1 },
    card: { status: "searched", ms: 3, tx: 1 },
    delivery: { ms: 3, tx: 1 }, paging: false,
  });
  assert.deepEqual(await service().find(scope, query, options), result);
  assert.deepEqual(transactions, order);
  assert.equal(records.length, 1);
});

test("queryless find measures the recent read and skips raw and card", async () => {
  const { observed, records, transactions, embeds } = await fixture();
  await observed.find(scope, null, options);
  await delay(0);
  assert.equal(records.length, 1);
  const [record] = records;
  checkTransactions(record, transactions, ["memory", "delivery"]);
  assert.equal(record.memory.status, "searched");
  assert.deepEqual(record.raw, skipped);
  assert.deepEqual(record.card, skipped);
  assert.equal(record.gateMs, 0);
  assert.equal(record.embedMs, null);
  assert.equal(embeds(), 0);
});

test("find with one requested kind skips the other layers", async () => {
  const { observed, records, transactions } = await fixture();
  await observed.find(scope, query, { ...options, kinds: ["raw"] });
  await delay(0);
  assert.equal(records.length, 1);
  const [record] = records;
  checkTransactions(record, transactions, ["raw", "delivery"]);
  assert.deepEqual(record.memory, skipped);
  assert.deepEqual(record.card, skipped);
  assert.equal(record.raw.status, "searched");
  assert.equal(record.embedMs, null);
  assert.equal(record.paging, false);
});

test("paging attributes shared cursor reads and continuation embedding to the active layers", async () => {
  const { observed, records, service, transactions } = await fixture();
  const first = await observed.find(scope, query, { ...options, cursors: {} });
  await delay(0);
  assert.equal(records.length, 1);
  checkTransactions(records[0], transactions.splice(0), ["identity", "memory", "raw", "card", "delivery"]);
  assert.equal(records[0].paging, true);
  const raw = first.layers.raw.nextCursor;
  assert.equal(typeof raw, "string");
  const continuation = { ...options, cursors: { raw } };
  const page = await observed.find(scope, query, continuation);
  await delay(0);
  assert.equal(records.length, 2);
  const record = records[1];
  checkTransactions(record, transactions.splice(0), ["identity", "raw", "delivery"]);
  assert.ok(page.raw.length > 0);
  assert.equal(record.paging, true);
  assert.equal(record.raw.status, "searched");
  assert.equal(record.gateMs, 7);
  assert.equal(record.embedMs, 41);
  assert.deepEqual(record.memory, skipped);
  assert.deepEqual(record.card, skipped);
  assert.deepEqual(await service().find(scope, query, continuation), page);
});

test("failed layers count attempted transactions and rejected calls emit a record", async () => {
  const { observed, records, transactions } = await fixture({ rawFails: true });
  const result = await observed.find(scope, query, options);
  assert.equal(result.layers.raw.status, "unavailable");
  await delay(0);
  assert.equal(records.length, 1);
  checkTransactions(records[0], transactions.splice(0), ["memory", "raw", "card", "delivery"]);
  assert.deepEqual(records[0].raw, { status: "unavailable", ms: 3, tx: 1 });
  await assert.rejects(observed.find(scope, query, { ...options, limit: 0 }), { code: "invalid_input" });
  await delay(0);
  assert.equal(records.length, 2);
  checkTransactions(records[1], transactions, []);
  assert.deepEqual(records[1], {
    version: 1, totalMs: 0, gateMs: 0, embedMs: null,
    memory: skipped, raw: skipped, card: skipped, delivery: { ms: 0, tx: 0 }, paging: false,
  });
});

test("a synchronous embedding failure leaves a later layer free to retry", async () => {
  const { observed, records, service, transactions, failNextEmbed } = await fixture();
  const plain = service();
  const first = await plain.find(scope, query, { ...options, cursors: {} });
  const cursors = { memory: first.layers.memory.nextCursor, raw: first.layers.raw.nextCursor };
  assert.equal(typeof cursors.memory, "string");
  assert.equal(typeof cursors.raw, "string");
  transactions.length = 0;
  failNextEmbed();
  const expected = await plain.find(scope, query, { ...options, cursors });
  assert.equal(expected.layers.memory.status, "unavailable");
  assert.equal(expected.layers.raw.status, "ok");
  const order = transactions.splice(0);
  failNextEmbed();
  assert.deepEqual(await observed.find(scope, query, { ...options, cursors }), expected);
  await delay(0);
  assert.equal(records.length, 1);
  const [record] = records;
  checkTransactions(record, transactions, order, "memory");
  assert.equal(record.gateMs, 14);
  assert.equal(record.embedMs, 82);
});

test("throwing and rejecting observers leave find results and errors unchanged", async () => {
  const { service } = await fixture();
  const expected = await service().find(scope, query, options);
  const fail = () => { throw new Error("observer failed"); };
  for (const observer of [fail, async () => fail()]) {
    const find = service(observer).find;
    assert.deepEqual(await find(scope, query, options), expected);
    await assert.rejects(find(scope, query, { ...options, limit: 0 }), { code: "invalid_input" });
    await delay(0);
  }
});

test("P1 observer delivery follows settlement of both successful and rejected finds", async () => {
  const { service } = await fixture();
  const records = [];
  const find = service(async record => {
    records.push(record);
    const until = performance.now() + 300;
    while (performance.now() < until) {}
  }).find;

  const start = performance.now();
  await find(scope, query, options);
  assert.equal(records.length, 0, "the fulfilled find settles before the observer starts");
  assert.ok(performance.now() - start < 275, "find resolves without the observer's busy wait");
  await delay(0);
  assert.equal(records.length, 1);

  await assert.rejects(find(scope, query, { ...options, limit: 0 }), { code: "invalid_input" });
  assert.equal(records.length, 1, "the rejected find settles before the observer starts");
  await delay(0);
  assert.equal(records.length, 2);
  checkShape(records[1]);
});

test("P1 timing preserves gate-to-embed promise turns and the send-time pause boundary", async () => {
  let trace;
  let pauseAfter;
  let paused;
  let turns;
  let dispatchTurn;
  const { service } = await fixture({
    onGate() {
      if (!trace) return;
      trace.push("approved");
      queueMicrotask(function tick() {
        turns++;
        if (turns === pauseAfter) {
          paused = true;
          trace.push("paused");
        }
        if (turns < 12) queueMicrotask(tick);
      });
    },
    onEmbed() {
      if (!trace) return;
      dispatchTurn = turns;
      trace.push(paused ? "blocked" : "sent");
      if (paused) throw new CoreError("internal_error");
    },
  });
  const plain = service();
  const timed = service(() => {});
  const first = await plain.find(scope, query, { ...options, cursors: {} });
  const raw = first.layers.raw.nextCursor;
  assert.equal(typeof raw, "string");

  async function run(service, findOptions, boundary) {
    trace = [];
    pauseAfter = boundary;
    paused = false;
    turns = 0;
    dispatchTurn = null;
    const result = await service.find(scope, query, findOptions);
    await delay(0);
    return { result, dispatchTurn, trace };
  }

  for (const findOptions of [{ ...options, kinds: ["memory"] }, options, { ...options, cursors: { raw } }]) {
    const expected = await run(plain, findOptions);
    assert.deepEqual(expected.trace, ["approved", "sent"]);
    // The next tick is queued behind the regular dispatch in the same microtask checkpoint.
    const boundary = expected.dispatchTurn + 1;
    const paused = await run(plain, findOptions, boundary);
    assert.deepEqual(paused.trace, ["approved", "sent", "paused"]);
    assert.deepEqual(await run(timed, findOptions, boundary), paused);
    assert.deepEqual(await run(timed, findOptions), expected);
  }
});

test("P1 timing preserves inherited getters and non-enumerable storage ports", async t => {
  for (const inherited of [true, false]) {
    await t.test(inherited ? "prototype getter" : "non-enumerable port", async () => {
      const { service, observed, records, transactions } = await fixture({
        storagePorts(ports) {
          const { lexical, recent } = ports;
          if (inherited) {
            delete ports.lexical;
            delete ports.recent;
            Object.setPrototypeOf(ports, {
              get lexical() {
                assert.equal(this, ports);
                return lexical;
              },
              get recent() {
                assert.equal(this, ports);
                return recent;
              },
            });
          } else Object.defineProperties(ports, { lexical: { enumerable: false }, recent: { enumerable: false } });
          return Object.freeze(ports);
        },
      });
      const findOptions = { ...options, kinds: ["memory"] };
      for (const text of [query, null]) {
        const expected = await service().find(scope, text, findOptions);
        assert.equal(expected.memories.length, 1);
        const order = transactions.splice(0);
        assert.deepEqual(await observed.find(scope, text, findOptions), expected);
        await delay(0);
        assert.equal(records.length, 1);
        assert.equal(records[0].memory.status, "searched");
        checkTransactions(records.pop(), transactions.splice(0), order);
      }
    });
  }
});
