import assert from "node:assert/strict";
import { test } from "node:test";
import { createSqliteAdapter, openSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch } from "./storage-fixtures.mjs";

const options = { capabilities: { placement: true, documentCards: true } };

test("an ambiguous legacy card outcome without a retry row stays closed", async t => {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  storage = await openStorage(path);
  let now = 1;
  const { documentCards, placement, uow } = createSqliteAdapter(storage, { ...options, now: () => now });
  const scope = { owner: "owner", namespace: null };
  const card = { id: "card", scope, origin: "import", title: "Guide", body: "Guide body", contentHash: "fixture-hash",
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  await uow.run(scope.owner, {}, async tx => {
    await documentCards.put(tx, scope, card);
    await storage.port(tx, scope.owner, { write: true }, db => {
      db.prepare("INSERT INTO cairn_document_card_outcomes VALUES (?, ?, ?, ?)")
        .run(...scopeKey(scope), card.id, card.contentHash);
    });
  });
  now += 10 * 3_600_000;
  const pending = () => uow.run(scope.owner, { readOnly: true }, tx => placement.pendingCards(tx, scope, { limit: 5 }));
  assert.deepEqual(await pending(), []);
  await uow.run(scope.owner, {}, tx => placement.markCardsFailed(tx, scope, [card.id], "model_timeout"));
  now += 3_600_000;
  assert.deepEqual(await pending(), []);
});

test("SQLite rejects a topic attempt budget above three", async t => {
  const { path, remove } = scratch();
  t.after(remove);
  await assert.rejects(async () => {
    const adapter = await openSqliteAdapter(path, { ...options, topicMaxAttempts: 4 });
    await adapter.close();
  }, { code: "invalid_input" });
});
