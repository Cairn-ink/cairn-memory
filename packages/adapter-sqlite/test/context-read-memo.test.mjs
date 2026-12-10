import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { hasRawFence } from "../src/raw-lineage.mjs";
import { readRawRow } from "../src/raw-rows.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: "project\0notes" };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const search = { query: "sextant", types: ["memory"], intent: "current", semantic: false };
const source = { kind: "mcp", client: null, sessionId: null };
const session = { client: "client", sessionId: "source" };

async function fixture(t) {
  const file = scratch();
  let sqlite;
  t.after(async () => {
    try { await sqlite?.close(); }
    finally { file.remove(); }
  });
  sqlite = await openStorage(file.path);
  const adapter = createSqliteAdapter(sqlite, { capabilities: { contextRead: true, contextRawRead: true } });
  const api = createMemoryService({ storage: adapter, clock: assemblyClock(), config: {},
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  return { adapter, api, read: fn => adapter.uow.run(scope.owner, { readOnly: true }, fn),
    write: fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn),
    lookup: (tx, fn) => sqlite.port(tx, scope.owner, {}, fn) };
}

function memory(text) {
  return { text, kind: "fact", origin: "explicit", source, confidence: 1,
    textHash: "sha256:" + sha256(text), embedding: { model: "fixture", vector: new Float32Array([1, 2]) } };
}

test("memo misses stay in the snapshot and a later transaction sees the archive and fence", async t => {
  const { adapter, read, write, lookup } = await fixture(t);
  const id = "turn";
  const row = { id, role: "user", content: "A brass sextant was on the shelf.", occurredAtMs: 1 };
  const selected = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  const raw = tx => lookup(tx, db => readRawRow(db, scope, session, id));
  const fenced = tx => lookup(tx, db => hasRawFence(db, scope,
    adapter.hashSessionKey(scope, session.client, session.sessionId)));

  const snapshot = read(async tx => {
    try {
      assert.equal(await raw(tx), undefined);
      assert.equal(await fenced(tx), false);
    } finally {
      selected.resolve();
    }
    await resumed.promise;
    assert.equal(await raw(tx), undefined);
  });
  try {
    await selected.promise;
    await write(tx => adapter.raw.importArchive(tx, scope, session, [row]));
  } finally {
    resumed.resolve();
    await snapshot;
  }
  await read(async tx => {
    const archived = await raw(tx);
    assert.deepEqual(archived?.message, row);
    assert.throws(() => { archived.message.content = "changed"; }, TypeError);
    assert.deepEqual((await raw(tx))?.message, row);
    assert.equal(await fenced(tx), false);
  });
  await write(tx => adapter.raw.fenceSession(tx, scope, session));
  assert.equal(await read(fenced), true);
});

test("a memoized entry is immutable across ports in a single snapshot", async t => {
  const { adapter, read, write } = await fixture(t);
  const body = "The brass sextant is wrapped in cloth.";
  const { id } = await write(tx => adapter.memories.insert(tx, scope, memory(body), [], 1));
  const prepare = DatabaseSync.prototype.prepare;
  let gets = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    const statement = prepare.call(this, sql);
    if (sql.includes("FROM cairn_memories WHERE") && sql.endsWith("AND id = ?")) {
      const get = statement.get.bind(statement);
      statement.get = (...args) => {
        gets++;
        return get(...args);
      };
    }
    return statement;
  });
  await read(async tx => {
    const first = await adapter.memories.get(tx, scope, id);
    assert.equal(gets, 1);
    const second = await adapter.memories.get(tx, { ...scope }, id);
    assert.equal(gets, 1);
    assert.strictEqual(first, second);
    assert.throws(() => { first.text = "changed"; }, TypeError);
    assert.throws(() => { first.scope.namespace = "changed"; }, TypeError);
    assert.throws(() => { first.embedding.vector[0] = 9; }, TypeError);
    assert.equal(second.text, body);
  });
});

test("Context Read observes a forget committed after an earlier read", async t => {
  const { adapter, api, read, write } = await fixture(t);
  const body = "The brass sextant is wrapped in cloth.";
  const { id } = await write(tx => adapter.memories.insert(tx, scope, memory(body), [], 1));
  const before = await api.readContext(readSet, search);
  assert.ok(before.assembly.items.some(item => item.ref.id === id));
  assert.equal((await api.forget(scope, id, source)).status, "forgotten");
  const after = await api.readContext(readSet, search);
  assert.ok(!after.assembly.items.some(item => item.ref.id === id));
  assert.equal(await read(tx => adapter.memories.get(tx, scope, id)), null);
});
