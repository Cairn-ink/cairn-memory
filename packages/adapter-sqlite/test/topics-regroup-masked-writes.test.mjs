import assert from "node:assert/strict";
import test from "node:test";
import { bindTopicRegroupProposal } from "../../core/src/topics/regroup-plan.mjs";
import { coreDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

async function fixture(t) {
  const file = scratch();
  const storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: { placement: true } });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  const { uow } = adapter;
  const { port } = storage;
  const rows = protectedIds => uow.run(scope.owner, { readOnly: true }, tx => port(tx, scope.owner, {}, db => ({
    topics: db.prepare("SELECT id, title, parent_ids FROM cairn_topics ORDER BY id").all()
      .map(({ id, title, parent_ids }) => ({ id, title, parents: JSON.parse(parent_ids) })),
    protectedTopics: db.prepare("SELECT * FROM cairn_topics WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id")
      .all(JSON.stringify(protectedIds)),
    sources: db.prepare("SELECT topic_id AS topicId, memory_id AS memoryId, revision FROM cairn_topic_sources ORDER BY 1, 2").all(),
    memberships: db.prepare("SELECT topic_id AS topicId, memory_id AS memoryId, placed_at_us FROM cairn_topic_memberships ORDER BY 1, 2").all(),
  })));
  const removeMask = () => uow.run(scope.owner, {}, tx => port(tx, scope.owner, { write: true }, db =>
    db.prepare("DELETE FROM cairn_suppression_facts").run()));
  const observeWrites = async (tx, run) => {
    const changes = () => port(tx, scope.owner, { write: true }, db => db.prepare("SELECT total_changes() AS count").get().count);
    const before = await changes();
    const counts = await run();
    return { counts, wrote: (await changes()) !== before };
  };
  return { ...adapter, rows, removeMask, observeWrites };
}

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
