import assert from "node:assert/strict";
import { test } from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { coreDigest, factIncarnationBody, hostedV1Digest, regroupTopics } from "@cairn-ink/core";
import { createMemoryAdapter } from "../../adapter-memory/src/index.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";
import { freshTitle, hiddenIsland, hiddenText, hiddenTitle, markedText, page, rawText, visibleIsland } from "./regroup-mask-guard-cases.mjs";

const scope = { owner: "studio", namespace: null };
const address = { client: "fixture", sessionId: "workshop", messageId: "archived-turn" };

async function fileHiddenMemory(memories, topics, write, newL1) {
  const textHash = "sha256:" + (await coreDigest(hiddenText)).value;
  const { id, revision } = await write(tx => memories.insert(tx, scope,
    { text: hiddenText, textHash, kind: "fact", origin: "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null }, embedding: null },
    [{ ...address, role: "user", excerpt: rawText, occurredAtMs: 1 }], 2));
  const { createdTopics } = await topics.file({ memoryId: id, revision }, { parentIds: [], newL1 });
  return { id, createdTopics };
}

async function fileHiddenCard({ documentCards, placement }, topics, write, newL1) {
  const id = "archived-guide";
  const { memoryId, revision } = await topics.save("A guide is kept with the equipment.");
  const contentHash = "sha256:" + sha256(hiddenText);
  const card = { id, scope, origin: "manual", title: hiddenTitle, body: hiddenText, contentHash,
    date: null, sourceMessage: null, sourceMemories: [{ id: memoryId, revision }],
    sentences: [{ start: 0, end: hiddenText.length, source: address }], stale: [] };
  assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
  const { indexRevision } = await topics.snapshot();
  const { createdTopics } = await write(tx => placement.applyCardPlacement(tx, scope,
    { indexRevision, cards: [{ cardId: id, contentHash }] },
    { items: [{ cardId: id, parentIds: [], newL1 }] }));
  return { id, createdTopics };
}

for (const kind of ["SQLite", "Memory"]) {
  test(`${kind} regroups visible topics and withholds masked evidence without preparation`, async t => {
    const capabilities = { placement: true, rawArchive: true };
    let adapter;
    if (kind === "SQLite") {
      const file = scratch();
      t.after(async () => {
        try { await adapter?.close(); }
        finally { file.remove(); }
      });
      adapter = createSqliteAdapter(await openStorage(file.path), { capabilities });
    } else {
      adapter = createMemoryAdapter({ capabilities: { ...capabilities, documentCards: true } });
    }
    const { uow, memories, raw, suppressions } = adapter;
    const read = work => uow.run(scope.owner, { readOnly: true }, work);
    const write = work => uow.run(scope.owner, { pauseLock: true }, work);
    const topics = topicRegroupFixture({ ...adapter, scope });
    const rawPage = () => read(tx => raw.listRaw(tx, { owner: scope.owner, namespaces: [null] }, page));
    assert.equal((await write(tx => raw.archive(tx, { ...address, scope, eventId: "archive", payloadDigest: sha256(rawText) },
      [{ id: address.messageId, role: "user", content: rawText, occurredAtMs: 1 }]))).archived, 1);
    const newL1 = { title: hiddenTitle, parentL2Ids: [], newL2Title: hiddenIsland };
    const { id: hiddenMember, createdTopics } = kind === "SQLite" ? await fileHiddenMemory(memories, topics, write, newL1) :
      await fileHiddenCard(adapter, topics, write, newL1);
    const hidden = createdTopics.find(({ level }) => level === "L1");
    const island = createdTopics.find(({ level }) => level === "L2");
    assert.ok(hidden && island);
    const anchor = await topics.topic("Shared shelves", { newIsland: visibleIsland });
    const fresh = await topics.topic(freshTitle);

    const viewPage = kind === "SQLite" ? { ...page, projection: "hosted" } : page;
    const topicViews = () => read(async tx => ({
      catalog: await adapter.placement.catalog(tx, scope, page),
      list: await adapter.placement.list(tx, scope, viewPage),
      members: await adapter.placement.members(tx, scope, hidden.id, viewPage),
      islandMembers: await adapter.placement.members(tx, scope, island.id, viewPage),
    }));
    const encode = value => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item);
    const member = await read(tx => kind === "SQLite" ? memories.get(tx, scope, hiddenMember) :
      adapter.documentCards.get(tx, scope, hiddenMember));
    const before = await topicViews();
    assert.ok(before.catalog.items.some(({ id, title }) => id === hidden.id && title === hiddenTitle));
    assert.ok(before.list.items.some(({ id, title }) => id === hidden.id && title === hiddenTitle));
    assert.ok(before.members.items.some(({ id }) => id === hiddenMember));
    assert.ok(before.islandMembers.items.some(({ id }) => id === hiddenMember));
    assert.ok((await rawPage()).items.some(({ content }) => content === rawText));
    assert.ok(encode(member).includes(hiddenText));
    const secrets = [hiddenTitle, hiddenIsland, hiddenText, hiddenMember, rawText];

    // A preexisting mark must allow a successful apply while withholding the
    // evidence throughout. A stale-proposal rejection alone could pass without applying.
    const digest = await hostedV1Digest(markedText);
    const fact = { ...scope, actionId: "forget", kind: "text", origin: "forget", mode: "exact",
      text: { digests: [digest], maskedSpans: 1 } };
    assert.equal((await write(tx => suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact))))).created, true);

    let preparations = 0;
    if (kind === "SQLite") {
      const prepare = adapter.placement.prepareRegroupMasks;
      assert.equal(typeof prepare, "function");
      adapter.placement.prepareRegroupMasks = (...args) => {
        preparations++;
        return prepare(...args);
      };
    } else {
      assert.equal("prepareRegroupMasks" in adapter.placement, false);
    }
    const placement = { ...adapter.placement };
    delete placement.prepareRegroupMasks;
    assert.equal("prepareRegroupMasks" in placement, false);
    const proposals = [];
    const requests = [];
    const apply = placement.applyRegroup;
    placement.applyRegroup = async function (tx, target, revision, proposal) {
      proposals.push(proposal);
      return apply.call(this, tx, target, revision, proposal);
    };
    const result = await regroupTopics({
      scope, placement, uow, memories, newTopicIds: [fresh.id],
      gate: { async assertOpen() {} },
      model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }, { startSend }) {
        requests.push(input);
        assert.deepEqual(input.topics.map(({ title }) => title), [freshTitle]);
        assert.deepEqual(input.islands.map(({ title }) => title), [visibleIsland]);
        return startSend(async () => ({ assignments: [{ t: input.topics[0].id, p: [input.islands[0].id] }], newIsland: null }));
      } },
    });
    assert.equal(preparations, 0);
    assert.equal(requests.length, 1);
    assert.equal(proposals.length, 1);
    assert.deepEqual(proposals[0].assignments, [{ topicId: fresh.id, islandIds: [anchor.islandId] }]);
    assert.deepEqual(result, { status: "applied", mode: "join", topicsChanged: 1,
      islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 });
    const { topics: visibleTopics, islands } = await topics.snapshot();
    const after = await topicViews();
    const archived = await rawPage();
    assert.deepEqual(after.members.items, []);
    assert.deepEqual(after.islandMembers.items, []);
    assert.deepEqual(archived.items, []);
    assert.ok(visibleTopics.every(({ id }) => id !== hidden.id));
    assert.ok(islands.every(({ id }) => id !== island.id));
    assert.deepEqual(visibleTopics.find(({ id }) => id === fresh.id).parentIds, [anchor.islandId]);
    const delivered = encode([requests, proposals, result, after, archived, visibleTopics, islands]);
    for (const secret of secrets) assert.ok(!delivered.includes(secret), "Regroup and later reads withhold the evidence");
  });
}
