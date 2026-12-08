import assert from "node:assert/strict";
import test from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { capabilities } from "@cairn-ink/core";
import { coreFingerprintLabels, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createCardRawSourceChecks } from "../src/context-raw-read.mjs";
import { createDocumentCardStore, createForgottenReceiptCheck } from "../src/document-cards.mjs";
import { createFactMatcher } from "../src/fact-match.mjs";
import { createMemoryStore } from "../src/memory-store.mjs";
import { createFactStore } from "../src/privacy.mjs";
import { createRawPorts } from "../src/raw.mjs";
import { createReceiptReadSafety } from "../src/receipt-read-safety.mjs";
import { createCardVisibility, createCardVisibilityInputs } from "../src/retrieval.mjs";
import { createTopicStore } from "../src/topics.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

function fixture() {
  const flags = capabilities({ placement: true, documentCards: true, rawArchive: true });
  const now = () => 100;
  const newId = () => crypto.randomUUID();
  const work = createUnitOfWork({}, now, true);
  const { uow, port, runSeed } = work;
  const keys = { async userKey() { return null; } };
  const ringKeys = async () => [];
  const matchFacts = createFactMatcher(false);
  const raw = createRawPorts(work, keys, ringKeys, coreFingerprintLabels);
  const { receiptReadSafety } = createReceiptReadSafety(ringKeys, raw.receiptSourcesVisible);
  const { sourceVisible } = createCardRawSourceChecks(raw, matchFacts, receiptReadSafety);
  const checkReceipt = createForgottenReceiptCheck(matchFacts, ringKeys);
  const { cardVisibilityInput, amendmentWithheld } =
    createCardVisibilityInputs(matchFacts, keys, sourceVisible, raw.sourceWithholding, checkReceipt);
  const documentCards = createDocumentCardStore(port, now, cardVisibilityInput, amendmentWithheld, false, undefined, checkReceipt);
  const placement = createTopicStore(port, flags, newId, now, matchFacts, {},
    createCardVisibility(cardVisibilityInput), raw.maskedTopicSourceReader);
  const { memories } = createMemoryStore(port, flags, newId, matchFacts);
  const { suppressions } = createFactStore(port, runSeed, { now }, matchFacts);
  const rows = () => work.dump(true, true)[0].topics;
  const removeMask = () => runSeed(scope.owner, tx => port.write(tx, scope, "conditional", () =>
    (getState, _markDirty, run) => {
      getState().facts.clear();
      run.stateWritten = true;
    }));
  return { uow, placement, memories, raw: raw.raw, suppressions, documentCards, rows, removeMask };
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
