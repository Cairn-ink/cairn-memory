import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createPostgresDocumentCardStore, createPostgresMemoryStore, createPostgresTopicStore,
  createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const sha256 = text => createHash("sha256").update(text).digest("hex");

test("Postgres distinguishes stale topic indexes from memory and card guard conflicts", migrationDbTest, async (t) => {
  const scope = { owner: "owner", namespace: null };
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  const uow = createPostgresUnitOfWork(source);
  const memories = createPostgresMemoryStore();
  const documentCards = createPostgresDocumentCardStore();
  const placement = createPostgresTopicStore({ documentCards });
  const write = (fn) => uow.run(scope.owner, {}, fn);
  const index = () => uow.run(scope.owner, { readOnly: true }, async (tx) =>
    (await placement.catalog(tx, scope, { cursor: null, limit: 1 })).indexRevision);
  const staleIndex = await index();
  const text = "A note";
  const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, {
    kind: "fact", origin: "explicit", text, textHash: `sha256:${sha256(text)}`, confidence: 1,
    source: { kind: "mcp", client: null, sessionId: null },
    embedding: { model: "fixture", vector: [1, ...Array(1535).fill(0)] },
  }, [], 1));
  const body = "A guide";
  const card = { id: "card", scope, origin: "import", title: "Guide", body, contentHash: sha256(body),
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  await write(tx => documentCards.put(tx, scope, card));
  const currentIndex = await index();
  assert.ok(currentIndex > staleIndex);

  const applyMemory = (indexRevision, revision) => write(tx => placement.applyPlacement(tx, scope,
    { indexRevision, memoryRevisions: [{ memoryId, revision }] }, { items: [{ memoryId, parentIds: [] }] }));
  const applyCard = (indexRevision, parentIds) => write(tx => placement.applyCardPlacement(tx, scope,
    { indexRevision, cards: [{ cardId: card.id, contentHash: card.contentHash }] },
    { items: [{ cardId: card.id, parentIds }] }));

  await t.test("memory revision mismatch", () =>
    assert.rejects(applyMemory(currentIndex, revision + 1), { code: "revision_conflict" }));
  await t.test("invalid card parent", () =>
    assert.rejects(applyCard(currentIndex, ["missing-parent"]), { code: "revision_conflict" }));
  await t.test("stale index for memory apply", () =>
    assert.rejects(applyMemory(staleIndex, revision), { code: "topic_index_moved" }));
  await t.test("stale index for card apply", () =>
    assert.rejects(applyCard(staleIndex, []), { code: "topic_index_moved" }));
});
