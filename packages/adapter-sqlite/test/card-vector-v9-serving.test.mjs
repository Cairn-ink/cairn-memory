import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { openSqliteAdapter, upgradeSqliteStore } from "../src/index.mjs";
import { editFixture } from "./legacy/fixtures.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const source = { kind: "mcp", client: null, sessionId: null };
const capabilities = { documentCards: true, contextRead: true };

function schema(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return { version: db.prepare("PRAGMA user_version").get().user_version,
      objects: db.prepare("SELECT * FROM sqlite_master ORDER BY type, name").all() };
  } finally {
    db.close();
  }
}

test("a v9 store serves cards and forget operations with its original schema", async () => {
  const { path, remove } = scratch();
  try {
    const initial = await openSqliteAdapter(path);
    await initial.close();
    let expectedStoreId;
    editFixture(path, db => {
      db.exec("DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance; DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9");
      expectedStoreId = db.prepare("SELECT store_id FROM cairn_store").get().store_id;
    });
    const before = schema(path);
    assert.equal(before.version, 9);
    const adapter = await openSqliteAdapter(path, { capabilities });
    try {
      assert.equal("cardVector" in adapter.contextRead, false);
      const cards = adapter.documentCards;
      assert.equal("embeddingBacklog" in cards, false);
      assert.equal("putEmbedding" in cards, false);
      const service = contextReadTestService(adapter);
      const write = fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn);
      const read = fn => adapter.uow.run(scope.owner, { readOnly: true }, fn);
      assert.equal(await read(tx => adapter.contextRead.cardVectorsStored(tx, readSet, {})), false);
      const text = "Exact source text for a separate memory.";
      const session = { client: "fixture", sessionId: "source" };
      const message = { id: "message", role: "user", content: text, occurredAtMs: 1 };
      const key = { ...session, scope, eventId: "event", payloadDigest: sha256(text) };
      assert.equal((await write(tx => adapter.raw.archive(tx, key, [message]))).archived, 1);
      const saved = await service.save(scope, text, source);
      assert.equal(saved.status, "saved");
      const memoryId = saved.item.id;
      const body = "Albatross field notes.";
      const card = { scope, id: "notes", origin: "manual", title: "Albatross", body, contentHash: sha256(body),
        date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
      const vector = { model: "fixture", vector: Float32Array.of(1, 0) };
      assert.equal((await write(tx => cards.put(tx, scope, card, vector))).status, "inserted");
      const revised = { ...card, title: "Albatross observations" };
      assert.equal((await write(tx => cards.put(tx, scope, revised))).status, "replaced");
      const linked = { ...card, id: "linked" };
      assert.equal((await write(tx => cards.put(tx, scope, linked))).status, "inserted");
      assert.equal((await write(tx => cards.linkMemories(tx, scope, linked.id,
        [{ id: memoryId, revision: saved.item.revision }]))).status, "linked");
      const query = { query: "albatross", types: ["card"], intent: "current" };
      const found = await service.findCandidates(readSet, query);
      assert.deepEqual(found.items.map(item => item.ref.id).sort(), [linked.id, card.id]);
      assert.equal((await read(tx => adapter.raw.listRaw(tx, readSet, { cursor: null, limit: 10 }))).items.length, 1);

      assert.equal((await service.forget(scope, memoryId, source)).status, "forgotten");
      assert.equal(await read(tx => adapter.memories.get(tx, scope, memoryId)), null);
      assert.equal(await read(tx => cards.get(tx, scope, linked.id)), null);
      assert.deepEqual((await read(tx => adapter.raw.listRaw(tx, readSet, { cursor: null, limit: 10 }))).items, []);
      await write(tx => cards.purgeById(tx, scope, card.id, "forget"));
      assert.equal(await read(tx => cards.get(tx, scope, card.id)), null);
      assert.deepEqual((await service.findCandidates(readSet, query)).items, []);

      const another = { ...message, id: "another", content: "Another raw record." };
      assert.equal((await write(tx => adapter.raw.archive(tx,
        { ...key, eventId: "another", payloadDigest: sha256(another.content) }, [another]))).archived, 1);
      assert.deepEqual(await write(tx => adapter.raw.deleteConversation(tx, scope, session)), { rawDeleted: 1 });
      assert.deepEqual((await read(tx => adapter.raw.listRaw(tx, readSet, { cursor: null, limit: 10 }))).items, []);
    } finally {
      await adapter.close();
    }
    assert.deepEqual(schema(path), before);

    const backupDirectory = join(dirname(path), "backup");
    assert.deepEqual(await upgradeSqliteStore({ path, backupDirectory, expectedStoreId,
      quiescence: { admissionsClosed: true, writersStopped: true, readersDrained: true, oldHandlesClosed: true } }),
    { from: 9, to: 10, backupDirectory });
    assert.equal(schema(path).version, 10);
  } finally {
    remove();
  }
});
