import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { cachedRawTokenRows } from "../src/context-raw-read.mjs";
import { rawRowsNewestFirst } from "../src/raw-rows.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { fixture, scratch, seedFact, testAccess } from "./storage-fixtures.mjs";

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

async function publish(adapter, selection = readSet) {
  for (let i = 0; i < 5; i++) if (await adapter.maintainContextRaw(selection)) return;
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

test("Raw search resumes within a NULL time tie when masking frees space in the first batch", async t => {
  const adapter = await open(t);
  // Keep the mask in the first namespace. Large texts with a text fact can be withheld before masking.
  const project = { owner: scope.owner, namespace: "project\0archive" };
  const selection = { owner: scope.owner, namespaces: [null, project.namespace], accessGenerations: [1, 1] };
  const hidden = message("hidden", "The archive contact is fixture@example.net.", start);
  // Five large rows leave 34 units under 4 Mi. With hidden pending, the batch ends at a.
  // After its mask verdict, b fits and c does not. A key-only seek would read z again.
  const large = (id, time) => message(id, `archive ${id}`.padEnd(838_854), time);
  const rows = [
    large("z", start + 3), large("y", start + 2), large("x", start + 1), large("w", start),
    large("a", null), message("b", "archive b", null), large("c", null),
  ];
  await adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
    await adapter.raw.importArchive(tx, scope, session, [hidden]);
    await adapter.raw.importArchive(tx, project, session, rows);
  });
  const digest = await hostedV1Digest("The archive contact is [REDACTED].");
  await seedFact(adapter, { ...scope, actionId: "passage", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [digest], maskedSpans: 1 } });
  await publish(adapter, selection);

  const result = await adapter.uow.run(scope.owner, { readOnly: true }, tx =>
    adapter.contextRead.raw.search(tx, selection, "archive", { limit: 24, lexicalOnly: true }));
  const counted = cachedRawTokenRows(adapter.contextRead.raw).map(key => JSON.parse(JSON.parse(key)[4]));
  assert.deepEqual(counted, ["z", "y", "x", "w", "a", "b"]);
  assert.deepEqual(result.turns.map(turn => turn.messageId).sort(), [...counted].sort());
  assert.equal(result.coverage, "partial");
});

test("every Raw cursor retrieves exactly the remaining keys across time ties and NULLs", async t => {
  const store = await fixture();
  t.after(store.close);
  const keys = [
    [start, "a", "a", "a"], [start, "a", "a", "b"], [start, "a", "b", "a"], [start, "b", "a", "a"],
    [0, "a", "a", "z"], [null, "a", "a", "c"], [null, "a", "a", "d"],
  ];
  await store.adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
    for (const [time, client, sessionId, id] of keys) {
      await store.adapter.raw.importArchive(tx, scope, { client, sessionId }, [message(id, "archive", time)]);
    }
  });
  await testAccess(store, scope, {}, db => {
    let after;
    for (let i = 0; i <= keys.length; i++) {
      const remaining = Array.from(rawRowsNewestFirst(db, scope, after), row =>
        [row.occurred_at_ms, row.client_key, row.session_key, row.message_key]);
      assert.deepEqual(remaining.map(([time, ...key]) => [time, ...key.map(value => JSON.parse(value))]), keys.slice(i));
      after = remaining[0];
    }
  });
});
