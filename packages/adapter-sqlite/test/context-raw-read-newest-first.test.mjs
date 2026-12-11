import assert from "node:assert/strict";
import { test } from "node:test";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const session = { client: "client", sessionId: "thread" };
const DAY = 86_400_000, start = Date.UTC(2025, 0, 2);
const message = (id, content, occurredAtMs) => ({ id, role: "user", content, occurredAtMs });

async function open(t) {
  const file = scratch();
  const storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: { contextRead: true, contextRawRead: true } });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  return adapter;
}

async function publish(adapter) {
  for (let i = 0; i < 5; i++) if (await adapter.maintainContextRaw(readSet)) return;
  assert.fail("Raw inventory checkpoint did not publish");
}

const search = (adapter, query) => adapter.uow.run(scope.owner, { readOnly: true }, tx =>
  adapter.contextRead.raw.search(tx, readSet, query, { limit: 24, lexicalOnly: true }));

test("when the inventory cap ends the Raw scan, the rows it leaves out are the oldest, not the last by key", async t => {
  const adapter = await open(t);
  // Primary-key order puts the oldest row first and the newest row last; 4,098 rows fill the 4,096-row cap.
  const oldest = message("a-oldest", "archive quartz", start - DAY);
  const filler = Array.from({ length: 4096 }, (_, i) => message(`b-${String(i).padStart(4, "0")}`, "archive pebble", start + i));
  const newest = message("c-newest", "archive cobalt", start + 30 * DAY);
  await adapter.uow.run(scope.owner, { pauseLock: true }, tx =>
    adapter.raw.importArchive(tx, scope, session, [oldest, ...filler, newest]));
  await publish(adapter);

  const recent = await search(adapter, "cobalt");
  assert.deepEqual(recent.turns.map(({ messageId }) => messageId), [newest.id]);
  assert.equal(recent.coverage, "partial");
  assert.deepEqual(await search(adapter, "quartz"), { turns: [], coverage: "partial" });
});

test("Raw rows with the same time are scanned in primary-key order", async t => {
  const adapter = await open(t);
  // All at one time: the cap leaves out the last rows by key, as before.
  const rows = Array.from({ length: 4096 }, (_, i) => message(`b-${String(i).padStart(4, "0")}`, "archive pebble", start));
  const first = message("a-first", "archive quartz", start), last = message("c-last", "archive cobalt", start);
  await adapter.uow.run(scope.owner, { pauseLock: true }, tx =>
    adapter.raw.importArchive(tx, scope, session, [first, ...rows, last]));
  await publish(adapter);

  assert.deepEqual((await search(adapter, "quartz")).turns.map(({ messageId }) => messageId), [first.id]);
  assert.deepEqual((await search(adapter, "cobalt")).turns, []);
});
