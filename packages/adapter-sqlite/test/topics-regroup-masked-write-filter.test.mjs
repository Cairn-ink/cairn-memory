import assert from "node:assert/strict";
import test from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { planTopicRegroup } from "@cairn-ink/core";
import { coreDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { MAX_ISLANDS } from "../../core/src/topics/regroup-plan.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

async function adapterFor(t) {
  const file = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { file.remove(); }
  });
  adapter = await openSqliteAdapter(file.path, { capabilities: { placement: true } });
  return adapter;
}

const scope = { owner: "owner", namespace: null };
const address = { client: "fixture", sessionId: "archive", messageId: "turn" };
const rawText = "The kiln contact is fixture@example.net.";

function fixture(adapter) {
  const { uow, raw, memories, placement, suppressions } = adapter;
  const store = topicRegroupFixture({ ...adapter, scope });
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);

  async function hiddenMemory() {
    await write(tx => raw.archive(tx, { ...address, scope, eventId: "archive", payloadDigest: "a".repeat(64) },
      [{ id: address.messageId, role: "user", content: rawText, occurredAtMs: 1 }]));
    const text = "Evidence for kiln maintenance";
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id, revision } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "explicit",
      confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null },
    [{ ...address, role: "user", excerpt: rawText, occurredAtMs: 1 }], 2));
    return { memoryId: id, revision };
  }

  async function mask() {
    const digest = await hostedV1Digest("The kiln contact is [REDACTED].");
    await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "masked", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [digest], maskedSpans: 1 } }, "a".repeat(64)));
  }

  async function maskedTitle(title) {
    const guard = await hiddenMemory();
    const { createdTopics } = await store.file(guard, { parentIds: [],
      newL1: { title: "Kiln maintenance", parentL2Ids: [], newL2Title: title } });
    return createdTopics.find(({ level }) => level === "L2").id;
  }

  return { ...store, hiddenMemory, mask, maskedTitle };
}

function group(title, topics, keepId = null) {
  const topicIds = topics.map(({ id }) => id);
  return { keepId, title, topicIds, nameFrom: topicIds.slice(0, 1) };
}

const parents = (snapshot, topic) => snapshot.topics.find(({ id }) => id === topic.id).parentIds;
const island = (snapshot, id) => snapshot.islands.find(row => row.id === id);

for (const protection of ["title", "member"]) {
  test("a title collision with an island retained by its masked " + protection + " leaves independent writes intact", async t => {
    const store = fixture(await adapterFor(t));
    let islandId, protectedTopic;
    if (protection === "title") {
      islandId = await store.maskedTitle("Workshop");
      protectedTopic = await store.topic("Furnaces", { parentIds: [islandId] });
    } else {
      protectedTopic = await store.topic("Furnaces", { newIsland: "Workshop" });
      islandId = protectedTopic.islandId;
      await store.file(await store.hiddenMemory(), { parentIds: [protectedTopic.id] });
    }
    const clash = await store.topic("Kilns");
    const clear = await store.topic("Glazing");
    await store.mask();
    const before = await store.snapshot();
    assert.equal(island(before, islandId).title, protection === "title" ? null : "Workshop");
    const proposal = { mode: "full", islands: [
      ...(protection === "title" ? [group("Furnace notes", [protectedTopic], islandId)] : []),
      group("workshop", [clash]), group("Glazing station", [clear]),
    ] };
    const counts = await store.apply(before.indexRevision, proposal);
    assert.deepEqual(counts, { topicsChanged: 1, islandsCreated: 1, islandsRenamed: 0, islandsDeleted: 0 });
    const after = await store.snapshot();
    assert.deepEqual(island(after, islandId), island(before, islandId));
    assert.deepEqual(parents(after, protectedTopic), [islandId]);
    assert.deepEqual(parents(after, clash), []);
    const independent = after.islands.find(({ title }) => title === "Glazing station");
    assert.deepEqual(parents(after, clear), [independent.id]);
    assert.equal(after.islands.length, 2);
  });
}

test("a retained masked member uses one island slot and drops only the over-cap create", async t => {
  const store = fixture(await adapterFor(t));
  const protectedTopic = await store.topic("Furnaces", { newIsland: "Workshop" });
  await store.file(await store.hiddenMemory(), { parentIds: [protectedTopic.id] });
  const retired = await store.topic("Paint", { newIsland: "Painting" });
  const kept = [];
  for (let i = 0; i < MAX_ISLANDS - 2; i++) {
    kept.push(await store.topic("Topic " + i, { newIsland: "Island " + i }));
  }
  const first = await store.topic("Clay");
  const overflow = await store.topic("Glazing");
  await store.mask();
  const before = await store.snapshot();
  assert.equal(before.islands.length, MAX_ISLANDS);
  const proposal = { mode: "full", islands: [
    ...kept.map((topic, i) => group("Island " + i, [topic], topic.islandId)),
    group("Clay station", [first]), group("Glazing station", [overflow]),
  ] };
  assert.deepEqual(await store.apply(before.indexRevision, proposal),
    { topicsChanged: 2, islandsCreated: 1, islandsRenamed: 0, islandsDeleted: 1 });
  const after = await store.snapshot();
  assert.equal(after.islands.length, MAX_ISLANDS);
  assert.equal(island(after, retired.islandId), undefined);
  assert.deepEqual(parents(after, retired), []);
  assert.deepEqual(island(after, protectedTopic.islandId), island(before, protectedTopic.islandId));
  assert.deepEqual(parents(after, protectedTopic), [protectedTopic.islandId]);
  assert.deepEqual(parents(after, first), [after.islands.find(({ title }) => title === "Clay station").id]);
  assert.deepEqual(parents(after, overflow), []);
  assert.ok(after.islands.every(({ title }) => title !== "Glazing station"));
});

test("fallback naming uses the masked snapshot without reserving protected island titles in planning", async t => {
  const store = fixture(await adapterFor(t));
  const islandId = await store.maskedTitle("Kiln");
  const bench = await store.topic("Workbench", { parentIds: [islandId] });
  const shared = await store.topic("Ceramics");
  const fallback = await store.topic("Kiln");
  await store.mask();
  const before = await store.snapshot();
  assert.equal(island(before, islandId).title, null);
  const titles = ["Porcelain", "Stoneware", "Earthenware"];
  const proposal = { mode: "full", islands: [
    group("Workshop repair", [bench], islandId),
    ...titles.map(title => group(title, [shared])),
    group("Mixed firing", [shared, fallback]),
  ] };
  const planned = planTopicRegroup(before, proposal, () => crypto.randomUUID());
  assert.ok(planned.titles.some(({ id, title }) => id === islandId && title === "Workshop repair"));
  assert.ok(planned.titles.some(({ title, create }) => create && title === "Kiln"));

  assert.deepEqual(await store.apply(before.indexRevision, proposal),
    { topicsChanged: 1, islandsCreated: 3, islandsRenamed: 0, islandsDeleted: 0 });
  const after = await store.snapshot();
  assert.deepEqual(island(after, islandId), island(before, islandId));
  assert.deepEqual(after.islands.filter(({ id }) => id !== islandId).map(({ title }) => title).sort(), titles.sort());
  assert.deepEqual(parents(after, fallback), []);
  assert.equal(parents(after, shared).length, titles.length);
});
