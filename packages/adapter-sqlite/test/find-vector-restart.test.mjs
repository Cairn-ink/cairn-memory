import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { decodeCursor } from "../../core/src/retrieval/hosted-paging.mjs";
import { serviceFake } from "../../core/test/helpers/service-fake.mjs";
import { countReads } from "../../core/test/helpers/single-snapshot-find.mjs";
import { createSqliteAdapter, openSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const query = "cedar";
const model = "fixture-model";
const options = { now: () => 10_000, monotonicMs: () => 0, capabilities: { semanticRetrieval: true } };

async function seed(store, count) {
  const source = { kind: "mcp", client: "fixture", sessionId: null };
  await store.uow.run(scope.owner, { pauseLock: true }, async tx => {
    for (let i = 0; i < count; i++) {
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

async function fixture(t, { count = 3, open = openSqliteAdapter } = {}) {
  const file = scratch();
  let store;
  t.after(async () => {
    try { await store?.close(); }
    finally { file.remove(); }
  });
  store = await openSqliteAdapter(file.path, options);
  await seed(store, count);
  return {
    store,
    async reopen(warmupSignal = new AbortController().signal) {
      await store.close();
      // Keep the startup warm-up pending while the service reads the reopened store.
      const warmup = t.mock.method(AbortSignal, "timeout", () => warmupSignal);
      try { store = await open(file.path, options); }
      finally { warmup.mock.restore(); }
      assert.equal(warmup.mock.callCount(), 1);
      return store;
    },
  };
}

function service(storage, diagnostics = [], monotonicMs = options.monotonicMs) {
  const { deps } = serviceFake({ hasKey: false });
  return createMemoryService({
    ...deps, storage, model: null, embedder: null,
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
    diagnostics: event => diagnostics.push(event),
    gate: { async assertOpen() {} },
    clock: {
      nowMs: options.now, monotonicMs,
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

test("a cold vector fill leaves time to pack lexical context matches", async t => {
  let time = 0;
  let fillRows = 0;
  const monotonicMs = () => time;
  const f = await fixture(t, { count: 12, async open(path, options) {
    const backend = await openStorage(path);
    return createSqliteAdapter({ ...backend, port(tx, owner, options, work) {
      return backend.port(tx, owner, options, db => work({ ...db, prepare(sql) {
        const statement = db.prepare(sql);
        if (!sql.startsWith("SELECT owner_id, namespace_key, id, revision,")) return statement;
        return { *iterate(...args) {
          for (const row of statement.iterate(...args)) {
            fillRows++;
            time += 10;
            yield row;
          }
        } };
      } }));
    } }, { ...options, monotonicMs, capabilities: { ...options.capabilities, contextRead: true } });
  } });
  const store = await f.reopen();
  const { contextRead } = store;
  const { lexical } = contextRead;
  t.mock.method(contextRead, "lexical", async (...args) => {
    const result = await lexical(...args);
    assert.equal(result.rows.length, 12);
    time = 50;
    return result;
  });
  const result = await service(store, [], monotonicMs).readContext(readSet, {
    query, types: ["memory"], intent: "current", semantic: true, raw: false, deadlineMs: 80,
  });
  assert.equal(result.assembly.items.length, 12);
  assert.equal(fillRows, 1);
  assert.equal(time, 60);
  assert.equal(result.diagnostics.stops.deadline, false);
});

test("warm-up from an older read cannot publish across a visibility commit", async t => {
  const warmup = new AbortController();
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let backend, warming;
  // Seventeen rows remain after the commit, above the inline cache rebuild limit.
  const f = await fixture(t, { count: 18, async open(path, options) {
    backend = await openStorage(path);
    return createSqliteAdapter({ ...backend, uow: { run(owner, options, work) {
      return warming = backend.uow.run(owner, options, async tx => {
        entered.resolve();
        await resume.promise;
        await work(tx);
        // A published generation would report complete coverage for this empty owner.
        return store.vector.vector(tx, { owner, namespaces: readSet.namespaces }, Float32Array.of(1, 0), model, 1);
      });
    } } }, options);
  } });
  const store = await f.reopen(warmup.signal);
  warmup.abort();
  await Promise.race([entered.promise, warming]);
  try {
    await backend.uow.run(scope.owner, {}, tx => backend.port(tx, scope.owner, { write: true }, db => {
      const deleted = db.prepare("DELETE FROM cairn_memories WHERE id = (SELECT min(id) FROM cairn_memories)").run();
      assert.equal(deleted.changes, 1);
    }));
  } finally { resume.resolve(); }
  assert.deepEqual(await warming, { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
});
