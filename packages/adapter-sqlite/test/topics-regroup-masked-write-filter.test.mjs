import assert from "node:assert/strict";
import test from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { planTopicRegroup } from "@cairn-ink/core";
import { bindTopicRegroupProposal } from "../../core/src/topics/regroup-plan.mjs";
import { coreDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { MAX_ISLANDS } from "../../core/src/topics/regroup-plan.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, testAccess } from "./storage-fixtures.mjs";

async function adapterFor(t) {
  const file = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { file.remove(); }
  });
  const storage = await openStorage(file.path);
  adapter = createSqliteAdapter(storage, { capabilities: { placement: true } });
  const rows = () => testAccess({ adapter, port: storage.port }, scope, {}, db => ({
    topics: db.prepare("SELECT * FROM cairn_topics ORDER BY id").all()
      .map(row => ({ ...row, parentIds: JSON.parse(row.parent_ids) })),
    sources: db.prepare("SELECT * FROM cairn_topic_sources ORDER BY topic_id, memory_id").all(),
    outcomes: db.prepare("SELECT * FROM cairn_topic_outcomes ORDER BY memory_id").all(),
    memberships: db.prepare("SELECT * FROM cairn_topic_memberships ORDER BY topic_id, memory_id").all(),
    failures: db.prepare("SELECT * FROM cairn_topic_failures ORDER BY memory_id").all(),
  }));
  return { ...adapter, rows };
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

  return { ...store, hiddenMemory, mask, maskedTitle, rows: adapter.rows };
}

function group(title, topics, keepId = null) {
  const topicIds = topics.map(({ id }) => id);
  return { keepId, title, topicIds, nameFrom: topicIds.slice(0, 1) };
}

const parents = (snapshot, topic) => snapshot.topics.find(({ id }) => id === topic.id).parentIds;
const island = (snapshot, id) => snapshot.islands.find(row => row.id === id);
const storedTopics = async store => (await store.rows()).topics;

for (const protection of ["title", "member"]) {
  test("a title collision with an island retained by its masked " + protection + " aborts independent writes too", async t => {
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
    assert.deepEqual(before.modeBasis.islands.filter(({ id }) => !before.islands.some(row => row.id === id)),
      [{ id: islandId, named: true }]);
    assert.deepEqual(before.modeBasis.topics.find(({ id }) => id === protectedTopic.id), {
      id: protectedTopic.id, named: true, parentIds: [islandId], members: protection === "title" ? 1 : 2,
    });
    assert.equal(island(before, islandId), undefined);
    assert.ok(before.topics.every(({ id }) => id !== protectedTopic.id));
    assert.equal((await store.catalog()).items.find(({ id }) => id === islandId)?.title,
      protection === "title" ? null : "Workshop");
    const stored = await storedTopics(store);
    const original = await store.rows();
    const independentGroup = group("Glazing station", [clear]);
    await assert.rejects(store.apply(before, { mode: "full", islands: [
      group("workshop", [clash]), independentGroup,
    ] }), { code: "moc_title_conflict" });
    assert.deepEqual(await store.rows(), original);
    assert.deepEqual(await store.snapshot(), before);

    const counts = await store.apply(before, { mode: "full", islands: [independentGroup] });
    assert.deepEqual(counts, { topicsChanged: 1, islandsCreated: 1, islandsRenamed: 0, islandsDeleted: 0 });
    const after = await store.snapshot();
    assert.equal(island(after, islandId), undefined);
    const current = await storedTopics(store);
    assert.deepEqual(current.find(({ id }) => id === islandId), stored.find(({ id }) => id === islandId));
    assert.deepEqual(current.find(({ id }) => id === protectedTopic.id)?.parentIds, [islandId]);
    assert.deepEqual(parents(after, clash), []);
    const independent = after.islands.find(({ title }) => title === "Glazing station");
    assert.deepEqual(parents(after, clear), [independent.id]);
    assert.equal(after.modeBasis.islands.length, 2);
    assert.equal(current.filter(({ level }) => level === "L2").length, 2);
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
  assert.deepEqual(before.modeBasis.islands.filter(({ id }) => !before.islands.some(row => row.id === id)),
    [{ id: protectedTopic.islandId, named: true }]);
  assert.equal(before.modeBasis.islands.length, MAX_ISLANDS);
  const stored = await storedTopics(store);
  const fitting = [...kept.map((topic, i) => group("Island " + i, [topic], topic.islandId)),
    group("Clay station", [first])];
  const overCap = { mode: "full", islands: [...fitting, group("Glazing station", [overflow])] };
  const planned = planTopicRegroup(before, bindTopicRegroupProposal(before, overCap), () => crypto.randomUUID());
  assert.equal(planned.counts.islandsCreated, 1);
  assert.ok(planned.titles.every(({ title }) => title !== "Glazing station"));
  // Ask for an extra parent for Clay so the cap has a move to drop.
  const proposal = { mode: "full", islands: [...fitting, group("Glazing station", [first])] };
  assert.deepEqual(await store.apply(before, proposal),
    { topicsChanged: 2, islandsCreated: 1, islandsRenamed: 0, islandsDeleted: 1 });
  const after = await store.snapshot();
  assert.deepEqual(after.modeBasis.islands.filter(({ id }) => !after.islands.some(row => row.id === id)),
    [{ id: protectedTopic.islandId, named: true }]);
  assert.equal(after.modeBasis.islands.length, MAX_ISLANDS);
  assert.equal(island(after, retired.islandId), undefined);
  assert.deepEqual(parents(after, retired), []);
  assert.equal(island(after, protectedTopic.islandId), undefined);
  const current = await storedTopics(store);
  assert.equal(current.filter(({ level }) => level === "L2").length, MAX_ISLANDS);
  assert.deepEqual(current.find(({ id }) => id === protectedTopic.islandId),
    stored.find(({ id }) => id === protectedTopic.islandId));
  assert.deepEqual(current.find(({ id }) => id === protectedTopic.id)?.parentIds, [protectedTopic.islandId]);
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
  assert.deepEqual(before.modeBasis.islands, [{ id: islandId, named: true }]);
  assert.deepEqual(before.modeBasis.topics.find(({ id }) => id === bench.id),
    { id: bench.id, named: true, parentIds: [islandId], members: 1 });
  assert.equal(island(before, islandId), undefined);
  assert.ok(before.topics.every(({ id }) => id !== bench.id));
  assert.equal((await store.catalog()).items.find(({ id }) => id === islandId)?.title, null);
  const stored = await store.rows();
  await assert.rejects(store.apply(before, { mode: "full", islands: [
    group("Workshop repair", [shared], islandId),
  ] }), { code: "invalid_input" });
  await assert.rejects(store.apply(before, { mode: "full", islands: [
    group("Workshop repair", [bench]),
  ] }), { code: "invalid_input" });
  assert.deepEqual(await store.rows(), stored);
  assert.deepEqual(await store.snapshot(), before);
  const titles = ["Porcelain", "Stoneware", "Earthenware"];
  const proposal = { mode: "full", islands: [
    ...titles.map(title => group(title, [shared])),
    group("Mixed firing", [shared, fallback]),
  ] };
  const planned = planTopicRegroup(before, bindTopicRegroupProposal(before, proposal), () => crypto.randomUUID());
  assert.ok(planned.titles.some(({ title, create }) => create && title === "Kiln"));

  await assert.rejects(store.apply(before, proposal), { code: "moc_title_conflict" });
  assert.deepEqual(await store.rows(), stored);
  assert.deepEqual(await store.snapshot(), before);

  assert.deepEqual(await store.apply(before, { ...proposal, islands: proposal.islands.slice(0, -1) }),
    { topicsChanged: 1, islandsCreated: 3, islandsRenamed: 0, islandsDeleted: 0 });
  const after = await store.snapshot();
  assert.equal(island(after, islandId), undefined);
  const current = await storedTopics(store);
  const previous = stored.topics;
  assert.deepEqual(current.find(({ id }) => id === islandId), previous.find(({ id }) => id === islandId));
  assert.deepEqual(after.islands.map(({ title }) => title).sort(), titles.sort());
  assert.deepEqual(parents(after, fallback), []);
  assert.equal(parents(after, shared).length, titles.length);
});
