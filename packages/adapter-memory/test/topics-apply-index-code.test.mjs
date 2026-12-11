import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAdapter } from "../src/index.mjs";

test("memory adapter distinguishes stale topic indexes from memory and card guard conflicts", async (t) => {
  const scope = { owner: "owner", namespace: null };
  const { uow, memories, documentCards, placement } = createMemoryAdapter({
    capabilities: { placement: true, documentCards: true },
  });
  const write = (fn) => uow.run(scope.owner, {}, fn);
  const index = () => uow.run(scope.owner, { readOnly: true }, async (tx) =>
    (await placement.catalog(tx, scope, { cursor: null, limit: 1 })).indexRevision);
  const staleIndex = await index();
  const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, {
    kind: "fact", origin: "explicit", text: "A note", textHash: "sha256:" + "a".repeat(64),
    confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null,
  }, [], 1));
  const card = { id: "card", scope, origin: "import", title: "Guide", body: "A guide", contentHash: "guide-hash",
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
