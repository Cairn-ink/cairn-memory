import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { capabilities, regroupTopics } from "@cairn-ink/core";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { coreDigest, coreFingerprintLabels, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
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
  const { memories } = createMemoryStore(port, flags, newId, matchFacts);
  const { suppressions } = createFactStore(port, runSeed, { now }, matchFacts);
  const rebuild = () => {
    const placement = createTopicStore(port, flags, newId, now, matchFacts, {},
      createCardVisibility(cardVisibilityInput), raw.maskedTopicSourceReader);
    return helpers({ uow, placement, memories, raw: raw.raw, suppressions, documentCards });
  };
  const rows = () => {
    const { topics, outcomes, failures, cardOutcomes, cardFailures } = work.dump(true, true)[0].topics[0];
    return { topics, outcomes, failures, cardOutcomes, cardFailures,
      sources: topics.flatMap(({ id: topicId, sources }) => sources.map(source => ({ topicId, ...source }))),
      memberships: outcomes.flatMap(({ id: memoryId, revision, memberships }) =>
        memberships.map(([topicId, time]) => ({ topicId, memoryId, revision, time }))),
      cardMemberships: cardOutcomes.flatMap(({ id: cardId, memberships }) =>
        memberships.map(([topicId, time]) => ({ topicId, cardId, time }))),
    };
  };
  const removeMask = () => runSeed(scope.owner, tx => port.write(tx, scope, "conditional", () =>
    (getState, _markDirty, run) => {
      for (const [id, { fact }] of getState().facts) if (fact.actionId === "mask") getState().facts.delete(id);
      run.stateWritten = true;
    }));
  const failMaskedRead = t => t.mock.method(keys, "userKey", async () => { throw new Error("Key unavailable"); });
  return { store: rebuild(), rows, removeMask, failMaskedRead };
}

const scope = { owner: "owner", namespace: null };
const address = { client: "fixture", sessionId: "archive", messageId: "turn" };
const rawText = "The kiln contact is fixture@example.net.";
const maskedText = "The kiln contact is [REDACTED].";
const unrelatedText = "The library contact is [REDACTED].";
const digest = "a".repeat(64);

function helpers(adapter) {
  const { uow, raw, memories, placement, suppressions, documentCards } = adapter;
  const store = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);
  const archive = () => write(tx => raw.archive(tx, { ...address, scope, eventId: "archive", payloadDigest: digest },
    [{ id: address.messageId, role: "user", content: rawText, occurredAtMs: 1 }]));

  async function putCard(id, source, bound = false, body = "Kiln maintenance stays on schedule.") {
    const card = { id, scope, title: "Kiln guide", body, contentHash: body, origin: bound ? "manual" : "import",
      date: null, sourceMessage: null, sentences: bound ? [{ start: 0, end: body.length, source: address }] : [],
      sourceMemories: [{ id: source.memoryId, revision: source.revision }], stale: [] };
    await write(tx => documentCards.put(tx, scope, card));
    return card;
  }

  async function fileCard({ id: cardId, contentHash }, item) {
    const { indexRevision } = await store.snapshot();
    return write(tx => placement.applyCardPlacement(tx, scope, { indexRevision, cards: [{ cardId, contentHash }] },
      { items: [{ cardId, ...item }] }));
  }

  async function citedTopic() {
    assert.equal((await archive()).archived, 1);
    const text = "Evidence for kiln maintenance";
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact",
      origin: "explicit", confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null },
    [{ ...address, role: "user", excerpt: rawText, occurredAtMs: 1 }], 2));
    const { createdTopics } = await store.file({ memoryId, revision }, { parentIds: [],
      newL1: { title: "Kiln maintenance", parentL2Ids: [], newL2Title: "Workshop" } });
    return createdTopics.find(({ level }) => level === "L2").id;
  }

  async function mask(text = maskedText) {
    await write(async tx => suppressions.writeFact(tx, { ...scope, actionId: "mask", origin: "forget", kind: "text",
      mode: "exact", text: { digests: [await hostedV1Digest(text)], maskedSpans: 1 } }, digest));
  }

  const unfileCard = id => write(tx => placement.dropCard(tx, scope, id));
  return { ...store, archive, putCard, fileCard, unfileCard, citedTopic, mask };
}

async function blankParent(store, parentIds = []) {
  const forgotten = await store.topic("Old glaze notes", { newIsland: "Old glaze room" });
  const source = await store.save("Separate evidence for the kiln guide");
  assert.equal((await store.archive()).archived, 1);
  const card = await store.putCard("protected", source, true);
  const topic = parentIds.length ? await store.topic("Bridge", { parentIds: [forgotten.islandId, ...parentIds] }) : forgotten;
  await store.fileCard(card, { parentIds: [topic.id] });
  await store.erase(forgotten.memoryId);
  if (topic !== forgotten) await store.erase(topic.memoryId);
  return { islandId: forgotten.islandId, topicId: topic.id };
}

async function assertIdle(store, rows, before) {
  const calls = store.calls();
  const result = await store.run(() => ({ islands: [] }));
  assert.deepEqual({ calls: store.calls() - calls, result, rowsEqual: isDeepStrictEqual(await rows(), before) },
    { calls: 0, result: { status: "idle", mode: "idle" }, rowsEqual: true });
}

test("omitting a protected child leaves an already idle map and its unrelated island intact", async t => {
  const { store, rows, removeMask } = await fixture(t);
  const protectedTopic = await blankParent(store);
  const source = await store.save("Separate evidence for the glaze samples");
  const card = await store.putCard("independent", source);
  const { createdTopics } = await store.fileCard(card, { parentIds: [],
    newL1: { title: "Samples", parentL2Ids: [], newL2Title: "Samples room" } });
  // Remove the membership while keeping the card proof valid at its recorded hash.
  assert.equal((await store.unfileCard(card.id)).dropped, 1);
  const original = await store.snapshot();
  assert.equal(original.islands.find(({ id }) => id === protectedTopic.islandId).title, null);
  assert.deepEqual(original.topics.filter(({ id }) => id === protectedTopic.topicId)
    .map(({ title, members }) => [title, members]), [[null, 1]]);
  assert.deepEqual(original.topics.filter(({ id }) => id === createdTopics.find(({ level }) => level === "L1").id)
    .map(({ title, members }) => [title, members]), [["Samples", 0]]);

  const before = await rows();
  await assertIdle(store, rows, before);
  await store.mask();
  await assertIdle(store, rows, before);
  const masked = await store.snapshot();
  assert.deepEqual(masked.modeBasis.islands.filter(({ id }) => !masked.islands.some(row => row.id === id)),
    [{ id: protectedTopic.islandId, named: false }]);
  assert.deepEqual(masked.modeBasis.topics.find(({ id }) => id === protectedTopic.topicId),
    { id: protectedTopic.topicId, named: false, parentIds: [protectedTopic.islandId], members: 1 });
  assert.ok(masked.islands.every(({ id }) => id !== protectedTopic.islandId));
  assert.ok(masked.topics.every(({ id }) => id !== protectedTopic.topicId));
  await removeMask();
  const restored = await store.snapshot();
  assert.equal(JSON.stringify(restored), JSON.stringify({ ...original, indexRevision: restored.indexRevision }));
  await assertIdle(store, rows, before);
});

test("both stored parents of a protected topic are frozen, including a parent blanked by forget", async t => {
  const { store, rows } = await fixture(t);
  const second = await store.topic("Furnace notes", { newIsland: "Furnace room" });
  const bridge = await blankParent(store, [second.islandId]);
  const original = await store.snapshot();
  assert.deepEqual(original.topics.find(({ id }) => id === bridge.topicId).parentIds,
    [bridge.islandId, second.islandId].sort());
  assert.equal(original.islands.find(({ id }) => id === bridge.islandId).title, null);
  assert.equal(original.islands.find(({ id }) => id === second.islandId).title, "Furnace room");

  const before = await rows();
  await store.mask();
  await assertIdle(store, rows, before);
  const masked = await store.snapshot();
  assert.deepEqual(masked.modeBasis.islands,
    [{ id: bridge.islandId, named: false }, { id: second.islandId, named: true }].sort((a, b) => a.id.localeCompare(b.id)));
  assert.deepEqual(masked.modeBasis.topics.find(({ id }) => id === bridge.topicId),
    { id: bridge.topicId, named: false, parentIds: [bridge.islandId, second.islandId].sort(), members: 1 });
  assert.deepEqual(masked.islands, []);
  assert.deepEqual(masked.topics, []);
});

test("an unavailable island title freezes its connected islands until the masked read can decide", async t => {
  const { store, rows, failMaskedRead } = await fixture(t);
  const islandId = await store.citedTopic();
  const second = await store.topic("Furnace notes", { newIsland: "Furnace room" });
  await store.topic("Shared equipment", { parentIds: [islandId, second.islandId] });
  await store.mask(unrelatedText);
  const original = await store.snapshot();
  assert.equal(original.islands.find(({ id }) => id === islandId).title, "Workshop");

  const before = await rows();
  const fault = failMaskedRead(t);
  const masked = await store.snapshot();
  assert.ok(fault.mock.callCount() > 0);
  assert.equal((await store.catalog()).items.find(({ id }) => id === islandId).title, null);
  await assertIdle(store, rows, before);
  assert.deepEqual(masked.modeBasis.islands,
    [islandId, second.islandId].sort().map(id => ({ id, named: true })));
  assert.deepEqual(masked.islands, []);
  assert.deepEqual(masked.topics, []);

  fault.mock.restore();
  assert.deepEqual(await store.snapshot(), original);
  assert.equal((await store.catalog()).items.find(({ id }) => id === islandId).title, "Workshop");
  await assertIdle(store, rows, before);
});
