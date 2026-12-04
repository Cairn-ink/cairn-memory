import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { regroupTopics } from "@cairn-ink/core";
import { topicRegroupFixture } from "../../conformance/src/topics-regroup-cases.mjs";
import { verifyCardTitleReaders, verifyRegroupCardEvidence, verifyStaleRegroupAlias } from "../../conformance/src/topic-title-provenance-cases.mjs";
import { openSqliteAdapter, upgradeSqliteStore, verifySqliteUpgradeBackup } from "../src/index.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { editFixture } from "./legacy/fixtures.mjs";
import { scratch } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const capabilities = { placement: true, documentCards: true, inspect: true, rawArchive: true, rawSpans: true };
async function fixture(t, interleave = false) {
  const { path, remove } = scratch();
  const options = { capabilities, legacyInspectPlacements: true };
  const storage = interleave && await openStorage(path);
  let afterRegroupRead;
  const adapter = storage ? createSqliteAdapter({
    ...storage,
    async port(...args) {
      const result = await storage.port(...args);
      if (afterRegroupRead && result?.catalog?.proofs instanceof Map) {
        const purge = afterRegroupRead;
        afterRegroupRead = undefined;
        await purge();
      }
      return result;
    },
  }, options) : await openSqliteAdapter(path, options);
  t.after(async () => {
    try { await adapter.close(); }
    finally { remove(); }
  });
  return { ...adapter, scope, hashSession: adapter.hashSessionKey,
    afterRegroupRead(purge) { afterRegroupRead = purge; },
    async hardDelete(cardId) {
      editFixture(path, db => {
        db.exec("BEGIN");
        for (const table of ["cairn_document_card_outcomes", "cairn_document_card_memories", "cairn_document_cards"]) {
          const idColumn = table === "cairn_document_cards" ? "id" : "card_id";
          db.prepare(`DELETE FROM ${table} WHERE owner_id = ? AND ${idColumn} = ?`).run(scope.owner, cardId);
        }
        db.exec("COMMIT");
      });
    },
  };
}

for (const kind of ["withdrawal", "span", "tombstone", "alias", "coalesced", "stale-offer", "changed-hash", "hard-delete"]) {
  test("card title readers: " + kind, async t => verifyCardTitleReaders(await fixture(t), kind));
}

for (const kind of ["join", "full", "rename", "alias"]) {
  test("regroup title provenance: " + kind, async t => verifyRegroupCardEvidence(await fixture(t), kind));
}

test("10→11 certifies legacy titles; missing and malformed new proofs mask", async t => {
  const { path, remove } = scratch();
  t.after(remove);
  const initial = await openSqliteAdapter(path, { capabilities });
  const seed = adapter => topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
  const legacy = await seed(initial).topic("Legacy title");
  await initial.close();
  let expectedStoreId;
  editFixture(path, db => {
    expectedStoreId = db.prepare("SELECT store_id FROM cairn_store").get().store_id;
    db.exec(`DROP TRIGGER IF EXISTS cairn_retire_card_titles;
      DROP TABLE IF EXISTS cairn_topic_title_card_provenance; PRAGMA user_version = 10`);
  });
  const backupDirectory = join(dirname(path), "title-provenance-backup");
  const quiescence = { admissionsClosed: true, writersStopped: true, readersDrained: true, oldHandlesClosed: true };
  assert.deepEqual(await upgradeSqliteStore({ path, backupDirectory, expectedStoreId, quiescence }),
    { from: 10, to: 11, backupDirectory });
  const proof = verifySqliteUpgradeBackup({ backupDirectory, expectedStoreId });
  assert.deepEqual([proof.from, proof.to, proof.storeId], [10, 11, expectedStoreId]);
  const adapter = await openSqliteAdapter(path, { capabilities });
  try {
    const topics = seed(adapter);
    const missing = await topics.topic("Missing proof");
    const malformed = await topics.topic("Malformed proof");
    editFixture(path, db => {
      db.prepare("DELETE FROM cairn_topic_title_card_provenance WHERE topic_id = ?").run(missing.id);
      db.prepare("UPDATE cairn_topic_title_card_provenance SET card_sources = ? WHERE topic_id = ?")
        .run('[{"cardId":"missing-hash"}]', malformed.id);
    });
    const titles = new Map((await topics.catalog()).items.map(({ id, title }) => [id, title]));
    assert.equal(titles.get(legacy.id), legacy.title);
    assert.equal(titles.get(missing.id), null);
    assert.equal(titles.get(malformed.id), null);
  } finally {
    await adapter.close();
  }
});

test("stale regroup cannot restore a purged card island alias", async t => verifyStaleRegroupAlias(await fixture(t)));

test("stale regroup rejects a purge during SQLite's asynchronous proof check", async t => {
  const adapter = await fixture(t, true);
  await verifyStaleRegroupAlias(adapter, adapter.afterRegroupRead);
});

test("layout 10 withholds placement and preserves pending memory revisions and card hashes", async t => {
  const { path, remove } = scratch();
  t.after(remove);
  const initial = await openSqliteAdapter(path, { capabilities });
  let memory, card;
  try {
    memory = await topicRegroupFixture({ ...initial, scope, regroup: regroupTopics }).save("Pending memory");
    card = { id: "pending-card", scope, title: "Pending card", body: "Pending card body", contentHash: "fixture-hash",
      origin: "import", date: null, sourceMessage: null, sourceMemories: [{ id: memory.memoryId, revision: memory.revision }],
      sentences: [], stale: [] };
    await initial.uow.run(scope.owner, {}, tx => initial.documentCards.put(tx, scope, card));
  } finally {
    await initial.close();
  }
  let expectedStoreId;
  editFixture(path, db => {
    expectedStoreId = db.prepare("SELECT store_id FROM cairn_store").get().store_id;
    db.exec(`DROP TRIGGER cairn_retire_card_titles;
      DROP TABLE cairn_topic_title_card_provenance; PRAGMA user_version = 10`);
  });
  const legacy = await openSqliteAdapter(path, { capabilities });
  try {
    assert.equal(legacy.capabilities.placement, false);
    assert.equal(legacy.placement, undefined);
  } finally {
    await legacy.close();
  }
  await upgradeSqliteStore({
    path, expectedStoreId, backupDirectory: join(dirname(path), "layout-10-backup"),
    quiescence: { admissionsClosed: true, writersStopped: true, readersDrained: true, oldHandlesClosed: true },
  });
  const upgraded = await openSqliteAdapter(path, { capabilities });
  try {
    assert.equal(upgraded.capabilities.placement, true);
    await upgraded.uow.run(scope.owner, { readOnly: true }, async tx => {
      const [pendingMemory] = await upgraded.placement.pending(tx, scope, { limit: 1 });
      assert.deepEqual([pendingMemory.memoryId, pendingMemory.revision], [memory.memoryId, memory.revision]);
      assert.deepEqual(await upgraded.placement.pendingCards(tx, scope, { limit: 1 }),
        [{ cardId: card.id, contentHash: card.contentHash }]);
    });
  } finally {
    await upgraded.close();
  }
});
