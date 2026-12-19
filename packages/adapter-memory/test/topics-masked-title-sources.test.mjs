import assert from "node:assert/strict";
import test from "node:test";
import { coreDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const page = { limit: 10, cursor: null };
const address = { client: "fixture", sessionId: "archive", messageId: "turn" };
const rawText = "The kiln contact is fixture@example.net.";

test("Memory projects topic titles and pending title sources through the masked lane", async t => {
  const adapter = createMemoryAdapter({ capabilities: { rawArchive: true, documentCards: true, placement: true } });
  const { uow, placement, raw, memories, documentCards, suppressions } = adapter;
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);
  const archive = { ...address, scope, eventId: "archive", payloadDigest: "a".repeat(64) };
  await write(tx => raw.archive(tx, archive, [{ id: address.messageId, role: "user", content: rawText, occurredAtMs: 1 }]));
  async function save(text, receipts) {
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id, revision } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "explicit",
      confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null }, receipts, 2));
    return { memoryId: id, revision };
  }
  const hidden = await save("The kiln is serviced monthly.", [{ ...address, role: "user", excerpt: rawText, occurredAtMs: 1 }]);
  const clear = await save("The kiln uses a dedicated circuit.", []);
  async function file(source, item) {
    return write(async tx => {
      const { indexRevision } = await placement.catalog(tx, scope, page);
      return placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions: [source] },
        { items: [{ memoryId: source.memoryId, ...item }] });
    });
  }
  const { createdTopics } = await file(hidden, { parentIds: [], newL1: {
    title: "Maintenance", parentL2Ids: [], newL2Title: "Workshop",
  } });
  const topic = createdTopics.find(({ level }) => level === "L1");
  const island = createdTopics.find(({ level }) => level === "L2");
  await file(clear, { parentIds: [topic.id] });
  const body = "The kiln has a maintenance schedule.";
  const card = { id: "guide", scope, origin: "manual", title: "Guide", body, contentHash: "guide",
    date: null, sourceMessage: null, sentences: [], stale: [],
    sourceMemories: [hidden, clear].map(({ memoryId: id, revision }) => ({ id, revision })) };
  const filedCard = { ...card, id: "filed", contentHash: "filed" };
  await write(async tx => {
    await documentCards.put(tx, scope, card);
    await documentCards.put(tx, scope, filedCard);
    const { indexRevision } = await placement.catalog(tx, scope, page);
    await placement.applyCardPlacement(tx, scope, { indexRevision, cards: [{ cardId: filedCard.id, contentHash: filedCard.contentHash }] },
      { items: [{ cardId: filedCard.id, parentIds: [topic.id] }] });
  });
  const catalog = () => read(tx => placement.catalog(tx, scope, page));
  const snapshot = () => read(tx => placement.regroupSnapshot(tx, scope));
  const pending = () => read(tx => placement.pendingCards(tx, scope, { limit: 5, includeTitleSources: true }));
  assert.equal((await catalog()).items.find(({ id }) => id === island.id).title, island.title);
  assert.deepEqual((await snapshot()).islands[0].titleSources, [hidden]);
  assert.equal((await pending())[0].titleSources.length, 2);
  const digest = await hostedV1Digest("The kiln contact is [REDACTED].");
  await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "masked", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [digest], maskedSpans: 1 } }, "a".repeat(64)));
  const before = (await adapter.harness.dump())[0].topics;
  await t.test("catalog, list, members, and annotations", async () => {
    assert.deepEqual((await catalog()).items.map(({ title }) => title), [null, null]);
    for (const projection of [undefined, "hosted"]) {
      assert.deepEqual((await read(tx => placement.list(tx, scope, { ...page, projection }))).items.map(({ title }) => title),
        [null, null]);
      assert.equal((await read(tx => placement.members(tx, scope, topic.id, { ...page, projection }))).topic.title, null);
    }
    assert.deepEqual(await read(tx => placement.forMemories(tx, scope, [clear.memoryId])), [
      { memoryId: clear.memoryId, topics: [{ id: topic.id, title: null }] },
    ]);
    const annotations = await read(tx => placement.forCards(tx, scope, [filedCard.id]));
    assert.deepEqual(annotations, []);
    for (const marker of [filedCard.id, hidden.memoryId, body, rawText]) assert.ok(!JSON.stringify(annotations).includes(marker));
  });
  await t.test("regroup model snapshot and pending card title sources", async () => {
    const state = await snapshot();
    for (const row of [...state.topics, ...state.islands]) assert.deepEqual([row.title, row.titleSources], [null, []]);
    const cards = await pending();
    assert.deepEqual(cards, []);
    for (const marker of [card.id, hidden.memoryId, body, rawText]) assert.ok(!JSON.stringify(cards).includes(marker));
  });
  assert.deepEqual((await adapter.harness.dump())[0].topics, before);
});
