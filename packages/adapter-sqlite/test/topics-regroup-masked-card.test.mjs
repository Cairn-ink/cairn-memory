import assert from "node:assert/strict";
import test from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, testAccess } from "./storage-fixtures.mjs";

async function fixture(t) {
  const file = scratch();
  const storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: { placement: true, documentCards: true } });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  const access = (options, body) => testAccess({ adapter, port: storage.port }, scope, options, body);
  const rows = () => access({}, db => ({
    topics: db.prepare("SELECT * FROM cairn_topics ORDER BY id").all(),
    sources: db.prepare("SELECT * FROM cairn_topic_sources ORDER BY topic_id, memory_id").all(),
    cardOutcomes: db.prepare("SELECT * FROM cairn_document_card_outcomes ORDER BY card_id").all(),
    cardMemberships: db.prepare("SELECT * FROM cairn_document_card_memberships ORDER BY card_id, topic_id").all(),
  }));
  const removeMask = () => access({ write: true }, db => db.prepare("DELETE FROM cairn_suppression_facts").run());
  return { ...adapter, rows, removeMask };
}

const scope = { owner: "owner", namespace: null };
const address = { client: "fixture", sessionId: "archive", messageId: "turn" };
const rawText = "The kiln contact is fixture@example.net.";
const body = "Kiln maintenance stays on schedule.";

test("a full regroup preserves the island of an authored card hidden by its Raw binding", async t => {
  const { uow, placement, memories, raw, suppressions, documentCards, rows, removeMask } = await fixture(t);
  const store = topicRegroupFixture({ uow, placement, memories, documentCards, scope });
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);
  const { memoryId, revision } = await store.save("Evidence for the kiln guide");
  assert.equal((await write(tx => raw.archive(tx, { ...address, scope, eventId: "archive", payloadDigest: "a".repeat(64) },
    [{ id: address.messageId, role: "user", content: rawText, occurredAtMs: 1 }]))).archived, 1);
  const card = { id: "authored", scope, title: "Kiln guide", body, contentHash: "authored", origin: "manual", date: null,
    sourceMessage: null, sentences: [{ start: 0, end: body.length, source: address }],
    sourceMemories: [{ id: memoryId, revision }], stale: [] };
  assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
  const cardRead = () => read(tx => documentCards.get(tx, scope, card.id));
  const { indexRevision } = await store.snapshot();
  const { createdTopics } = await write(tx => placement.applyCardPlacement(tx, scope,
    { indexRevision, cards: [{ cardId: card.id, contentHash: card.contentHash }] },
    { items: [{ cardId: card.id, parentIds: [],
      newL1: { title: "Kiln Maintenance", parentL2Ids: [], newL2Title: "Workshop" } }] }));
  const topicId = createdTopics.find(({ level }) => level === "L1").id;
  const islandId = createdTopics.find(({ level }) => level === "L2").id;
  const original = await store.snapshot();
  const originalCard = await cardRead();
  assert.equal(originalCard.id, card.id);
  assert.deepEqual(original.topics.map(({ id, parentIds, members }) => ({ id, parentIds, members })),
    [{ id: topicId, parentIds: [islandId], members: 1 }]);
  assert.deepEqual(original.islands.map(({ id, title, topicIds }) => ({ id, title, topicIds })),
    [{ id: islandId, title: "Workshop", topicIds: [topicId] }]);

  const digest = await hostedV1Digest("The kiln contact is [REDACTED].");
  const stored = await rows();
  await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "masked", origin: "forget",
    kind: "text", mode: "exact", text: { digests: [digest], maskedSpans: 1 } }, "a".repeat(64)));
  assert.equal(await cardRead(), null);
  const masked = await store.snapshot();
  assert.deepEqual(masked.modeBasis, {
    islands: [{ id: islandId, named: true }],
    topics: [{ id: topicId, named: true, parentIds: [islandId], members: 1 }],
  });
  assert.deepEqual(masked.topics, []);
  assert.deepEqual(masked.islands, []);
  const catalog = await store.catalog();
  assert.deepEqual(catalog.items.find(({ id }) => id === topicId)?.parentIds, [islandId]);
  assert.equal(catalog.items.find(({ id }) => id === islandId)?.title, "Workshop");
  const regroup = snapshot => store.apply(snapshot.indexRevision, { mode: "full", islands: [] });
  const zero = { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };

  const first = await regroup(masked);
  assert.deepEqual(await rows(), stored);
  assert.deepEqual(first, zero);
  const afterFirst = await store.snapshot();
  assert.deepEqual(afterFirst, masked);
  assert.deepEqual(await regroup(afterFirst), zero);
  assert.deepEqual(await store.snapshot(), afterFirst);
  assert.deepEqual(await rows(), stored);

  await removeMask();
  assert.deepEqual(await cardRead(), originalCard);
  const restored = await store.snapshot();
  assert.deepEqual(restored.topics, original.topics);
  assert.deepEqual(restored.islands, original.islands);
  assert.deepEqual(await rows(), stored);
});
