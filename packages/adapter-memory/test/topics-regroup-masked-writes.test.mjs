import assert from "node:assert/strict";
import test from "node:test";
import { bindTopicRegroupProposal } from "../../core/src/topics/regroup-plan.mjs";
import { coreDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { capabilities } from "@cairn-ink/core";
import { coreFingerprintLabels } from "../../core/src/privacy/fingerprint.mjs";
import { createFactMatcher } from "../src/fact-match.mjs";
import { createMemoryStore } from "../src/memory-store.mjs";
import { createFactStore } from "../src/privacy.mjs";
import { createRawPorts } from "../src/raw.mjs";
import { createTopicStore } from "../src/topics.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

function fixture() {
  const flags = capabilities({ placement: true, rawArchive: true });
  const now = () => 100;
  const work = createUnitOfWork({}, now, true);
  const { uow, port, runSeed } = work;
  const matchFacts = createFactMatcher(false);
  const newId = () => crypto.randomUUID();
  const rawPorts = createRawPorts(work, { async userKey() { return null; } }, async () => [], coreFingerprintLabels);
  const placement = createTopicStore(port, flags, newId, now, matchFacts, {}, async () => true, rawPorts.maskedTopicSourceReader);
  const { memories } = createMemoryStore(port, flags, newId, matchFacts);
  const { suppressions } = createFactStore(port, runSeed, { now }, matchFacts);
  const rows = protectedIds => {
    const [{ topics: [stored] }] = work.dump();
    const { topics, outcomes } = stored;
    return {
      topics: topics.map(({ id, title, parentIds: parents }) => ({ id, title, parents })).sort(byId),
      protectedTopics: topics.filter(({ id }) => protectedIds.includes(id)).sort(byId),
      sources: topics.flatMap(({ id: topicId, sources }) => sources.map(source => ({ topicId, ...source }))).sort(bySource),
      memberships: outcomes.flatMap(({ id: memoryId, revision, memberships }) =>
        memberships.map(([topicId, time]) => ({ topicId, memoryId, revision, time }))).sort(bySource),
    };
  };
  const removeMask = () => runSeed(scope.owner, tx => port.write(tx, scope, "conditional", () =>
    (getState, _markDirty, run) => {
      getState().facts.clear();
      run.stateWritten = true;
    }));
  const observeWrites = async (tx, run) => {
    const counts = await run();
    const wrote = await port.write(tx, scope, "conditional", () => (_getState, _markDirty, transaction) =>
      Boolean(transaction.stateWritten || transaction.indexDirty || transaction.cardWrites));
    return { counts, wrote };
  };
  return { uow, placement, memories, suppressions, raw: rawPorts.raw, rows, removeMask, observeWrites };
}

const byId = (a, b) => a.id.localeCompare(b.id);
const bySource = (a, b) => a.topicId.localeCompare(b.topicId) || a.memoryId.localeCompare(b.memoryId);

const scope = { owner: "owner", namespace: null };
const page = { cursor: null, limit: 100 };
const address = { client: "fixture", sessionId: "archive", messageId: "turn" };
const rawText = "The kiln contact is fixture@example.net.";

test("full regroup preserves the title, source and membership of a masked-only island", async t => {
  const { uow, placement, memories, suppressions, raw, rows, removeMask, observeWrites } = await fixture(t);
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);
  const snapshot = () => read(tx => placement.regroupSnapshot(tx, scope));
  await write(tx => raw.archive(tx, { ...address, scope, eventId: "archive", payloadDigest: "a".repeat(64) },
    [{ id: address.messageId, role: "user", content: rawText, occurredAtMs: 1 }]));
  async function createTopic(title, receipts, parentIds, newL2Title) {
    const text = "Evidence for " + title;
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact",
      origin: "explicit", confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null }, receipts, 2));
    const { createdTopics } = await write(async tx => {
      const { indexRevision } = await placement.catalog(tx, scope, page);
      return placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions: [{ memoryId, revision }] },
        { items: [{ memoryId, parentIds: [], newL1: { title, parentL2Ids: parentIds, newL2Title } }] });
    });
    return { memoryId, revision, topic: createdTopics.find(({ level }) => level === "L1"),
      island: createdTopics.find(({ level }) => level === "L2") };
  }
  const hidden = await createTopic("Kiln Maintenance",
    [{ ...address, role: "user", excerpt: rawText, occurredAtMs: 1 }], [], "Workshop");
  const visible = await createTopic("Ovens", [], [hidden.island.id]);
  const detached = await createTopic("Glazing", [], []);
  const original = await snapshot();
  assert.equal(original.islands[0].title, "Workshop");
  const digest = await hostedV1Digest("The kiln contact is [REDACTED].");
  await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "masked", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [digest], maskedSpans: 1 } }, "a".repeat(64)));
  const stored = () => rows([hidden.island.id, hidden.topic.id, visible.topic.id]);
  const before = await stored();
  const hiddenIsland = current => current.islands.find(({ id }) => id === hidden.island.id);
  const hiddenSnapshot = await snapshot();
  assert.deepEqual(hiddenSnapshot.modeBasis.islands, [{ id: hidden.island.id, named: true }]);
  for (const topic of [hidden.topic, visible.topic]) {
    assert.deepEqual(hiddenSnapshot.modeBasis.topics.find(({ id }) => id === topic.id),
      { id: topic.id, named: true, parentIds: [hidden.island.id], members: 1 });
  }
  assert.equal(hiddenIsland(hiddenSnapshot), undefined);
  assert.ok(hiddenSnapshot.topics.every(({ id }) => id !== hidden.topic.id && id !== visible.topic.id));
  const catalogTitle = async () => {
    const { items } = await read(tx => placement.catalog(tx, scope, page));
    return items.find(({ id }) => id === hidden.island.id)?.title;
  };
  assert.equal(await catalogTitle(), null);

  async function regroup() {
    const state = await snapshot();
    return write(tx => observeWrites(tx, () => placement.applyRegroup(tx, scope, state.indexRevision, bindTopicRegroupProposal(state, {
      mode: "full",
      islands: [
        { keepId: state.islands.find(({ title }) => title === "Glazing station")?.id ?? null, title: "Glazing station",
          topicIds: [detached.topic.id], nameFrom: [detached.topic.id] },
      ],
    }))));
  }
  const first = await regroup();
  await t.test("the stored rows differ only by the independent group", async () => {
    const after = await stored();
    const created = after.topics.find(({ title }) => title === "Glazing station");
    assert.ok(created);
    const expectedTopics = before.topics.map(row => row.id === detached.topic.id
      ? { ...row, parents: [created.id] } : row);
    assert.deepEqual(after.topics.filter(row => row.id !== created.id), expectedTopics);
    assert.deepEqual(after.protectedTopics, before.protectedTopics);
    assert.deepEqual(after.memberships, before.memberships);
    assert.deepEqual(after.memberships.filter(({ memoryId }) => memoryId === hidden.memoryId),
      before.memberships.filter(({ memoryId }) => memoryId === hidden.memoryId));
    const sources = after.sources.filter(({ topicId }) => topicId === created.id);
    assert.ok(sources.length);
    assert.ok(sources.every(({ memoryId }) => memoryId !== hidden.memoryId));
    assert.deepEqual(after.sources.filter(({ topicId }) => topicId !== created.id), before.sources);
    assert.equal(first.counts.islandsCreated, 1);
    assert.equal(first.counts.islandsRenamed, 0);
    assert.equal(await catalogTitle(), null);
    assert.equal(hiddenIsland(await snapshot()), undefined);
  });

  const afterFirst = await stored();
  const second = await regroup();
  await t.test("the second regroup performs no writes", async () => {
    assert.equal(second.wrote, false);
    assert.deepEqual(second.counts, { islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0, topicsChanged: 0 });
    assert.deepEqual(await stored(), afterFirst);
  });

  await removeMask();
  await t.test("removing the masking fact restores the original title and sources", async () => {
    assert.deepEqual(hiddenIsland(await snapshot()), hiddenIsland(original));
    assert.deepEqual(await stored(), afterFirst);
  });
});
