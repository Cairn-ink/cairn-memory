import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [0] };
const selection = { types: ["memory", "card"], intent: "current" };
const vector = Float32Array.of(1, 0);
const embedding = { model: "model", dimensions: vector.length, vector };
const open = path => openSqliteAdapter(path, {
  capabilities: { contextRead: true, documentCards: true }, monotonicMs: () => 0,
});
const write = (store, work) => store.uow.run(scope.owner, { pauseLock: true }, work);
const read = (store, work) => store.uow.run(scope.owner, { readOnly: true }, work);
const card = id => ({ id, scope, origin: "manual", title: "Petrel notes", body: "A petrel dives for fish.",
  contentHash: "hash-" + id, date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] });
const put = (store, row, value) => write(store, tx => store.documentCards.put(tx, scope, row, value));
const putVector = (store, row) => write(store, tx => store.documentCards.putEmbedding(tx, scope,
  { id: row.id, scope, bodyRevision: 1 }, row.contentHash, embedding));
const observe = store => read(store, tx => store.contextRead.observeIndex(tx, readSet, selection));

test("vector writes preserve a published card index while content and visibility changes rebuild it", async () => {
  const file = scratch();
  let store;
  try {
    store = await open(file.path);
    const service = createMemoryService({ profile: "keyless-local", storage: store, clock: assemblyClock(() => 0),
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
    const find = (extra = {}) => service.findCandidates(readSet, { ...selection, query: "petrel", ...extra });
    const first = card("first"), second = card("second"), third = card("third");
    for (const row of [first, second, third]) await put(store, row);
    const { nextCursor } = await find({ limit: 1 });
    assert.ok(nextCursor);
    const published = await observe(store);
    assert.equal(published.byType.card.indexed, 3);
    assert.equal(await putVector(store, first), "stored");
    assert.equal((await put(store, second, embedding)).status, "unchanged");
    assert.deepEqual(await observe(store), published);
    assert.equal((await find()).trace.maintenance.canonicalRows, 0);
    assert.equal((await find({ limit: 1, cursor: nextCursor })).items.length, 1);

    for (const [change, indexed] of [
      [() => put(store, { ...first, body: "A petrel swims.", contentHash: "changed" }), 3],
      [() => write(store, tx => store.documentCards.hide(tx, scope, second.id, "delete")), 2],
      [() => write(store, tx => store.documentCards.purgeById(tx, scope, third.id, "forget")), 1],
    ]) {
      await change();
      assert.equal((await observe(store)).maintenance.cardPendingUnits, 2);
      const rebuilt = await find();
      assert.ok(rebuilt.trace.maintenance.canonicalRows > 0);
      assert.equal(rebuilt.coverage.byType.card.indexed, indexed);
    }
  } finally {
    try { await store?.close(); }
    finally { file.remove(); }
  }
});

test("the first card-only read finishes the rebuild while time remains", async () => {
  const file = scratch();
  let store;
  try {
    store = await open(file.path);
    const body = Array.from({ length: 875 }, (_, i) => (i + 100).toString(36).padStart(3, "0")).join(" ");
    for (let i = 0; i < 8; i++) {
      const row = card(`card-${i}`);
      await put(store, { ...row, title: i === 7 ? "Petrel" : "Weather", body });
    }
    const service = createMemoryService({ profile: "keyless-local", storage: store, clock: assemblyClock(() => 0),
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
    const result = await service.findCandidates(readSet, { types: ["card"], intent: "current", query: "petrel" });
    assert.deepEqual(result.items.map(({ ref }) => ref.id), ["card-7"]);
    assert.equal(result.coverage.status, "complete");
    assert.equal(result.coverage.byType.card.indexed, 8);
  } finally {
    try { await store?.close(); }
    finally { file.remove(); }
  }
});

test("another SQLite instance sees a stored vector after caching incomplete coverage", async () => {
  const file = scratch();
  let reader;
  try {
    reader = await open(file.path);
    const row = card("first");
    await put(reader, row);
    const search = store => read(store, tx =>
      store.contextRead.cardVector(tx, readSet, vector, embedding.model, 1, {}));
    assert.deepEqual((await search(reader)).coverage, { eligible: 1, embedded: 0, complete: false });
    // The adapter reserves the file within a process. Use a second process
    // to exercise the real writer and its independently opened connection.
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { openSqliteAdapter } from ${JSON.stringify(new URL("../src/adapter.mjs", import.meta.url).href)};
      const { path, row, model, coordinates } = JSON.parse(process.argv[1]);
      const { scope, id, contentHash } = row;
      const store = await openSqliteAdapter(path, { capabilities: { contextRead: true, documentCards: true } });
      try {
        const vector = Float32Array.from(coordinates);
        const search = () => store.uow.run(scope.owner, { readOnly: true }, tx => store.contextRead.cardVector(tx,
          { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] }, vector, model, 1, {}));
        assert.equal((await search()).coverage.embedded, 0);
        assert.equal(await store.uow.run(scope.owner, { pauseLock: true }, tx => store.documentCards.putEmbedding(tx,
          scope, { id, scope, bodyRevision: 1 }, contentHash, { model, dimensions: vector.length, vector })), "stored");
        assert.equal((await search()).coverage.embedded, 1);
      } finally { await store.close(); }
    `, JSON.stringify({ path: file.path, row, model: embedding.model, coordinates: [...vector] })]);
    const result = await search(reader);
    assert.deepEqual(result.coverage, { eligible: 1, embedded: 1, complete: true });
    assert.equal(result.rows[0].ref.id, row.id);
  } finally {
    try { await reader?.close(); }
    finally { file.remove(); }
  }
});
