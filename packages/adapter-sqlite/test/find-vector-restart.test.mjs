import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { decodeCursor } from "../../core/src/retrieval/hosted-paging.mjs";
import { serviceFake } from "../../core/test/helpers/service-fake.mjs";
import { countReads } from "../../core/test/helpers/single-snapshot-find.mjs";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const query = "cedar";
const model = "fixture-model";
const options = { now: () => 10_000, monotonicMs: () => 0, capabilities: { semanticRetrieval: true } };

async function seed(store) {
  const source = { kind: "mcp", client: "fixture", sessionId: null };
  await store.uow.run(scope.owner, { pauseLock: true }, async tx => {
    for (let i = 0; i < 3; i++) {
      const text = `Cedar specimen ${i}.`;
      await store.memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit", confidence: 1,
        source, embedding: { model, vector: [1, 0] },
      }, [], 1_000 + i);
    }
    await store.raw.archive(tx, {
      scope, client: source.client, sessionId: "archive", eventId: "event", payloadDigest: "a".repeat(64),
    }, Array.from({ length: 3 }, (_, i) => ({
      id: `message-${i}`, role: "user", occurredAtMs: 1_000 + i, content: `Cedar archive ${i}.`,
    })));
  });
}

async function fixture(t) {
  const file = scratch();
  let store;
  t.after(async () => {
    try { await store?.close(); }
    finally { file.remove(); }
  });
  store = await openSqliteAdapter(file.path, options);
  await seed(store);
  return {
    store,
    async reopen() {
      await store.close();
      // Keep the startup warm-up pending while the service reads the reopened store.
      const warmup = t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
      try { store = await openSqliteAdapter(file.path, options); }
      finally { warmup.mock.restore(); }
      assert.equal(warmup.mock.callCount(), 1);
      return store;
    },
  };
}

function service(storage, diagnostics = []) {
  const { deps } = serviceFake({ hasKey: false });
  return createMemoryService({
    ...deps, storage, model: null, embedder: null,
    diagnostics: event => diagnostics.push(event),
    gate: { async assertOpen() {} },
    clock: {
      nowMs: options.now, monotonicMs: options.monotonicMs,
      sha256Hex: async value => sha256(value),
      hmacHex: async (key, value) => createHmac("sha256", key).update(value).digest("hex"),
    },
    embedQuery: { async embedQuery() { return { model, vector: Float32Array.of(1, 0) }; } },
  });
}

function findPath(cursor) {
  assert.equal(typeof cursor, "string");
  const [position] = decodeCursor(cursor.split(".")[0]);
  return decodeCursor(position).at(-1);
}

test("hybrid find continues in one read after reopening with a cold vector cache", async t => {
  const f = await fixture(t);
  const options = { kinds: ["memory", "raw"], limit: 1 };
  const first = await service(f.store).find(scope, query, { ...options, cursors: {} });
  const cursors = { memory: first.layers.memory.nextCursor, raw: first.layers.raw.nextCursor };
  assert.equal(findPath(cursors.memory), "hybrid");
  assert.equal(typeof cursors.raw, "string");

  const counted = countReads(await f.reopen());
  const page = await service(counted.storage).find(scope, query, { ...options, cursors });
  assert.deepEqual(
    { reads: counted.reads(), status: page.layers.memory.status, code: page.layers.memory.code },
    { reads: 1, status: "ok", code: undefined },
  );
  assert.equal(page.layers.memory.count, 1);
  assert.equal(page.layers.raw.status, "ok");
  assert.equal(findPath(page.layers.memory.nextCursor), "hybrid");
});

test("first recall after reopening with a cold vector cache is hybrid", async t => {
  const f = await fixture(t);
  const diagnostics = [];
  const recall = await service(await f.reopen(), diagnostics).recall(scope, query, { mode: "search", limit: 1 });
  assert.deepEqual(diagnostics.filter(event => event.layer === "core_retrieval"), []);
  assert.equal(typeof recall.nextCursor, "string");
  assert.equal(decodeCursor(recall.nextCursor).at(-1), "hybrid");
});
