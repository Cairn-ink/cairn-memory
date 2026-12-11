import assert from "node:assert/strict";
import { test } from "node:test";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { advanceCardGeneration } from "../src/document-card-rows.mjs";
import { createIndexRevisions } from "../src/index-revisions.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { createTopicCardPlacement } from "../src/topic-card-placement.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const card = { id: "card", scope, origin: "import", title: "Guide", body: "A guide", contentHash: sha256("A guide"),
  date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
const cardGuards = [{ cardId: card.id, contentHash: card.contentHash }];
const cardProposal = (parentIds = []) => ({ items: [{ cardId: card.id, parentIds }] });

async function fixture(t) {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try {
      await storage?.close();
    } finally {
      remove();
    }
  });
  storage = await openStorage(path);
  const adapter = createSqliteAdapter(storage, { capabilities: { placement: true, documentCards: true } });
  const write = fn => adapter.uow.run(scope.owner, {}, fn);
  const index = () => adapter.uow.run(scope.owner, { readOnly: true }, async tx =>
    (await adapter.placement.catalog(tx, scope, { cursor: null, limit: 1 })).indexRevision);
  return { storage, adapter, write, index };
}

test("SQLite distinguishes stale topic indexes from memory and card guard conflicts", async (t) => {
  const { adapter: { memories, documentCards, placement }, write, index } = await fixture(t);
  const staleIndex = await index();
  const text = "A note";
  const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, {
    kind: "fact", origin: "explicit", text, textHash: `sha256:${sha256(text)}`, confidence: 1,
    source: { kind: "mcp", client: null, sessionId: null }, embedding: null,
  }, [], 1));
  await write(tx => documentCards.put(tx, scope, card));
  const currentIndex = await index();
  assert.ok(currentIndex > staleIndex);
  const applyMemory = (indexRevision, revision) => write(tx => placement.applyPlacement(tx, scope,
    { indexRevision, memoryRevisions: [{ memoryId, revision }] }, { items: [{ memoryId, parentIds: [] }] }));
  const applyCard = (indexRevision, parentIds) => write(tx => placement.applyCardPlacement(tx, scope,
    { indexRevision, cards: cardGuards }, cardProposal(parentIds)));

  await t.test("memory revision mismatch", () =>
    assert.rejects(applyMemory(currentIndex, revision + 1), { code: "revision_conflict" }));
  await t.test("invalid card parent", () =>
    assert.rejects(applyCard(currentIndex, ["missing-parent"]), { code: "revision_conflict" }));
  await t.test("stale index for memory apply", () =>
    assert.rejects(applyMemory(staleIndex, revision), { code: "topic_index_moved" }));
  await t.test("stale index for card apply", () =>
    assert.rejects(applyCard(staleIndex, []), { code: "topic_index_moved" }));
});

for (const [description, changeIndex, code] of [
  ["index movement takes precedence over failed visibility", true, "topic_index_moved"],
  ["a card generation change alone is a revision conflict", false, "revision_conflict"],
]) {
  test(`SQLite card apply re-check: ${description}`, async (t) => {
    const { storage: { uow, port }, adapter: { documentCards }, write, index } = await fixture(t);
    await write(tx => documentCards.put(tx, scope, card));
    const indexRevision = await index();
    const revisions = createIndexRevisions(uow, port);
    await assert.rejects(revisions.run(scope.owner, {}, tx => {
      const placement = createTopicCardPlacement(port, revisions, {
        inputReader: () => () => null,
        fileableBatch: () => async () => {
          await port(tx, scope.owner, { write: true }, db => {
            if (changeIndex) revisions.advanceDerived(db, tx);
            else advanceCardGeneration(db, scope);
          });
          return !changeIndex;
        },
      }, Date.now, {}, () => []);
      return placement.applyCardPlacement(tx, scope, { indexRevision, cards: cardGuards }, cardProposal());
    }), { code });
  });
}
