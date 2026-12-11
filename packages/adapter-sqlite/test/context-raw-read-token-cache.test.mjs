import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount } from "@cairn-ink/conformance/context-assembly";

// Every text the Raw reader tokenizes is recorded here, so a test can tell a cached row from a fresh one.
const core = JSON.stringify(import.meta.resolve("@cairn-ink/core"));
const observedCore = "data:text/javascript," + encodeURIComponent(`
  export * from ${core};
  import { termFrequencies as frequencies } from ${core};
  export const observation = { texts: [], onText: null };
  export function termFrequencies(text) {
    observation.texts.push(text);
    observation.onText?.(text);
    return frequencies(text);
  }
`);
const rawReader = new URL("../src/context-raw-read.mjs", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(context.parentURL === rawReader && specifier === "@cairn-ink/core" ? observedCore : specifier, context);
  },
});
const { observation } = await import(observedCore);
let createSqliteAdapter, cachedRawTokenRows;
try {
  ({ createSqliteAdapter } = await import("../src/adapter.mjs"));
  ({ cachedRawTokenRows } = await import("../src/context-raw-read.mjs"));
} finally {
  hook.deregister();
}
const { openStorage } = await import("../src/schema/open.mjs");
const { scratch } = await import("./storage-fixtures.mjs");

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const session = { client: "client", sessionId: "thread" };
const source = { kind: "mcp", client: null, sessionId: null };
const write = (adapter, work) => adapter.uow.run(scope.owner, { pauseLock: true }, work);
const message = (id, content) => ({ id, role: "user", content, occurredAtMs: Date.UTC(2025, 0, 2) });
// The message ids of the rows whose tokens a reader keeps (each cached key is the row's encoded primary key).
const cachedIds = adapter => cachedRawTokenRows(adapter.contextRead.raw).map(key => JSON.parse(JSON.parse(key)[4])).sort();

async function open(t, path) {
  const file = path ? null : scratch();
  const storage = await openStorage(path ?? file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: { contextRead: true, contextRawRead: true } });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await adapter.close(); } };
  t.after(async () => {
    try { await close(); }
    finally { file?.remove(); }
  });
  return { adapter, port: storage.port, path: path ?? file.path, close };
}

async function publish(adapter) {
  for (let i = 0; i < 5; i++) if (await adapter.maintainContextRaw(readSet)) return;
  assert.fail("Raw inventory checkpoint did not publish");
}

async function search(adapter, query, options = {}) {
  observation.texts = [];
  const result = await adapter.uow.run(scope.owner, { readOnly: true }, tx =>
    adapter.contextRead.raw.search(tx, readSet, query, { limit: 24, lexicalOnly: true, ...options }));
  return { result, tokenized: observation.texts.splice(0) };
}

const rows = [
  message("marble", "archive marble marble tile slab grain"),
  message("copper", "archive copper"),
  message("gravel", "archive gravel " + "The trail curves along the lakeshore. ".repeat(12).trimEnd()),
  message("cedar", "archive cedar bench by the gate"),
];

async function seeded(t) {
  const fixture = await open(t);
  await write(fixture.adapter, tx => fixture.adapter.raw.importArchive(tx, scope, session, rows));
  await publish(fixture.adapter);
  return fixture;
}

test("a second search reuses each row's tokens and returns what a cold reader returns", async t => {
  const { adapter, path, close } = await seeded(t);
  const first = await search(adapter, "marble copper");
  assert.deepEqual(first.tokenized.sort(), rows.map(({ content }) => content).sort());
  assert.deepEqual(cachedIds(adapter), rows.map(({ id }) => id).sort());

  const again = await search(adapter, "marble copper");
  assert.deepEqual(again.tokenized, []);
  assert.deepEqual(again.result, first.result);

  // Another query on the warm reader matches a reader that has never searched this store.
  const warm = await search(adapter, "gravel lakeshore cedar");
  assert.deepEqual(warm.tokenized, []);
  await close(); // one reader per store at a time
  const { adapter: cold } = await open(t, path);
  const fresh = await search(cold, "gravel lakeshore cedar");
  assert.equal(fresh.tokenized.length, rows.length);
  assert.deepEqual(warm.result.coverage, fresh.result.coverage);
  assert.deepEqual(warm.result.turns.map(({ witness, ...turn }) => turn), fresh.result.turns.map(({ witness, ...turn }) => turn));
});

test("a forgotten Raw row leaves the token cache on the next search", async t => {
  const { adapter } = await seeded(t);
  await search(adapter, "marble copper");
  assert.ok(cachedIds(adapter).includes("gravel"));

  const writer = createMemoryService({ storage: adapter, config: {}, model: null, embedder: null,
    gate: { async assertOpen() {} }, clock: assemblyClock(), tokens: { countTokens: fixtureCount } });
  const saved = await writer.save(scope, rows[2].content, source);
  assert.equal(saved.status, "saved");
  assert.equal((await writer.forget(scope, saved.item.id, source)).status, "forgotten");
  await publish(adapter);

  const after = await search(adapter, "gravel lakeshore");
  assert.deepEqual(after.result.turns, []);
  assert.deepEqual(after.tokenized, []);
  assert.deepEqual(cachedIds(adapter), ["cedar", "copper", "marble"]);
});

test("a deleted Raw row leaves the token cache, and a row written again under its identity is tokenized again", async t => {
  const { adapter, port } = await seeded(t);
  await search(adapter, "marble");
  const remove = () => write(adapter, tx => port(tx, scope.owner, { write: true }, db =>
    db.prepare("DELETE FROM cairn_raw_messages WHERE owner_id = ? AND message_key = ?").run(scope.owner, JSON.stringify("cedar"))));

  // Deleted and written again with other text before any search: the cached tokens no longer match the row.
  await remove();
  const replaced = message("cedar", "archive juniper hedge");
  await write(adapter, tx => adapter.raw.importArchive(tx, scope, session, [replaced]));
  await publish(adapter);
  const juniper = await search(adapter, "juniper");
  assert.deepEqual(juniper.tokenized, [replaced.content]);
  assert.deepEqual(juniper.result.turns.map(({ messageId }) => messageId), ["cedar"]);

  // Deleted, then searched: the row is gone from the cache even though nothing replaced it.
  await remove();
  await publish(adapter);
  await search(adapter, "marble");
  assert.deepEqual(cachedIds(adapter), ["copper", "gravel", "marble"]);
});

test("a search stopped by its signal keeps the rows it tokenized for the next search", async t => {
  const { adapter } = await seeded(t);
  const controller = new AbortController();
  let seen = 0;
  observation.onText = () => { if (++seen === 2) controller.abort(); };
  try {
    const stopped = await search(adapter, "marble", { signal: controller.signal });
    assert.deepEqual(stopped.result, { turns: [], coverage: "partial" });
    assert.equal(stopped.tokenized.length, 2);
  } finally {
    observation.onText = null;
  }
  assert.equal(cachedIds(adapter).length, 2);
  const next = await search(adapter, "marble");
  assert.equal(next.tokenized.length, rows.length - 2);
  assert.deepEqual(cachedIds(adapter), rows.map(({ id }) => id).sort());
});
