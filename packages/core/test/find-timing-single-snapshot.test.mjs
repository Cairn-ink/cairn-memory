import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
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
const sha256 = text => createHash("sha256").update(text).digest("hex");

async function fixture({ rankFailure, deliveryFailure = false, legacyIdentity = false } = {}) {
  const adapter = createMemoryAdapter({
    documentCardSearch: true,
    capabilities: { fingerprintKey: true, documentCards: true, rawArchive: true, inspect: true },
  });
  await adapter.uow.run(scope.owner, {}, async tx => {
    for (let i = 0; i < 2; i++) {
      const text = `Cedar cabinet ${i}`;
      const digest = sha256(text);
      await adapter.memories.insert(tx, scope, {
        text, textHash: "sha256:" + digest, kind: "fact", origin: "explicit", confidence: 1,
        source: { kind: "mcp", client: "fixture", sessionId: null }, embedding: null,
      }, [], 100 + i);
      await adapter.documentCards.put(tx, scope, {
        id: `card-${i}`, scope, origin: "manual", title: "Cedar", body: text, date: 100 + i,
        contentHash: digest, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
      });
      const { archived } = await adapter.raw.archive(tx, {
        scope, client: "fixture", sessionId: `source-${i}`, eventId: `event-${i}`, payloadDigest: digest,
      }, [{ id: `message-${i}`, role: "user", occurredAtMs: 100 + i, content: text }]);
      assert.equal(archived, 1);
    }
  });

  const { deps } = serviceFake();
  let ms = 0;
  let reads = 0;
  let observe;
  const rank = (kind, cost, fn) => (tx, ...args) => {
    ms += cost;
    if (rankFailure === kind) throw new CoreError("index_unavailable");
    return fn(tx, ...args);
  };
  const service = createMemoryService({
    ...deps,
    clock: { ...deps.clock, monotonicMs: () => ms, sha256Hex: async text => sha256(text) },
    findTiming: record => observe(record),
    storage: {
      ...adapter,
      ...(legacyIdentity && { inspect: { ...adapter.inspect, identityForFind: undefined } }),
      uow: {
        async run(owner, opts, body) {
          assert.deepEqual(opts, { readOnly: true });
          ms += 2;
          try {
            return await adapter.uow.run(owner, opts, async tx => {
              reads++;
              const result = await body(tx);
              if (deliveryFailure) throw new CoreError("storage_busy");
              return result;
            });
          } finally {
            ms += 3;
          }
        },
      },
      lexical: { ...adapter.lexical, lexical: rank("memory", 7, adapter.lexical.lexical) },
      raw: { ...adapter.raw, raw: rank("raw", 11, adapter.raw.raw) },
      documentCardCandidates: {
        ...adapter.documentCardCandidates, lexical: rank("card", 13, adapter.documentCardCandidates.lexical),
      },
      documentCards: {
        ...adapter.documentCards,
        get(...args) {
          ms += 17;
          return adapter.documentCards.get(...args);
        },
      },
    },
  });

  return async request => {
    const before = reads;
    const pending = new Promise(resolve => { observe = resolve; });
    const result = await service.find(scope, query, request);
    return { result, record: await pending, reads: reads - before };
  };
}

const phases = [...kinds, "delivery"];

function checkTiming({ record, reads }, tx, ms) {
  assert.equal(record.version, 1);
  assert.deepEqual(phases.map(phase => record[phase].tx), tx, "read attribution");
  assert.equal(tx.reduce((sum, count) => sum + count, 0), reads);
  const durations = phases.map(phase => record[phase].ms);
  assert.deepEqual(durations, ms, "rank and delivery durations");
  for (const duration of [...durations, record.totalMs, record.gateMs, record.embedMs ?? 0]) {
    assert.ok(Number.isFinite(duration) && duration >= 0);
  }
  assert.ok(durations.reduce((sum, duration) => sum + duration, 0) <= record.totalMs);
}

test("a successful shared read is counted on delivery", async () => {
  const find = await fixture();
  const page = await find(options);
  assert.deepEqual(kinds.map(kind => page.record[kind].status), Array(3).fill("searched"));
  assert.deepEqual(kinds.map(kind => page.result.layers[kind].count), [1, 1, 1]);
  checkTiming(page, [0, 0, 0, 1], [7, 11, 13, 22]);
});

for (const [rankFailure, tx, ms] of [
  ["memory", [0, 1, 1, 2], [7, 16, 18, 27]],
  ["raw", [0, 0, 1, 2], [7, 11, 18, 27]],
  ["card", [0, 0, 0, 2], [7, 11, 13, 10]],
]) {
  test(`a ${rankFailure} rank failure counts rollback, remaining ranks and delivery`, async () => {
    const find = await fixture({ rankFailure });
    const page = await find(options);
    assert.deepEqual(page.result.layers[rankFailure], { status: "unavailable", count: 0, code: "index_unavailable" });
    for (const kind of kinds) {
      assert.equal(page.record[kind].status, kind === rankFailure ? "unavailable" : "searched");
      if (kind !== rankFailure) assert.equal(page.result.layers[kind].count, 1);
    }
    checkTiming(page, tx, ms);
  });
}

test("a failed delivery transaction still counts the shared read", async () => {
  const find = await fixture({ deliveryFailure: true });
  const page = await find({ ...options, cursors: {} });
  for (const kind of kinds) {
    assert.equal(page.record[kind].status, "unavailable");
    assert.deepEqual(page.result.layers[kind], { status: "unavailable", count: 0, code: "storage_busy", nextCursor: null });
  }
  checkTiming(page, [0, 0, 0, 1], [7, 11, 13, 22]);
});

for (const legacyIdentity of [false, true]) {
  test(`a continued read counts ${legacyIdentity ? "a separate identity read" : "only the shared read"}`, async () => {
    const find = await fixture({ legacyIdentity });
    const first = await find({ ...options, cursors: {} });
    const raw = first.result.layers.raw.nextCursor;
    assert.equal(typeof raw, "string");
    const page = await find({ ...options, cursors: { raw } });
    assert.equal(page.record.paging, true);
    assert.equal(page.record.raw.status, "searched");
    assert.equal(page.result.raw.length, 1);
    checkTiming(page, [0, legacyIdentity ? 1 : 0, 0, 1], [0, 11, 0, 5]);
  });
}
