import assert from "node:assert/strict";
import test from "node:test";
import { capabilities, regroupTopics } from "@cairn-ink/core";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { coreDigest, coreFingerprintLabels, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { MAX_ISLANDS } from "../../core/src/topics/regroup-plan.mjs";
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
  return { store: rebuild(), rebuild, rows, removeMask };
}

const scope = { owner: "owner", namespace: null };
const binding = { client: "fixture", sessionId: "archive", messageId: "turn" };
const rawText = "The kiln contact is fixture@example.net.";
const maskedText = "The kiln contact is [REDACTED].";
const block = "a".repeat(64);
const zero = { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };

function helpers(adapter) {
  const { uow, raw, memories, placement, suppressions, documentCards } = adapter;
  const store = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);

  async function archive(address) {
    const result = await write(tx => raw.archive(tx, { ...address, scope, eventId: address.sessionId, payloadDigest: block },
      [{ id: address.messageId, role: "user", content: rawText, occurredAtMs: 1 }]));
    assert.equal(result.archived, 1);
  }

  async function hiddenTopic(newL2Title, parentIds = []) {
    await archive(binding);
    const text = "Evidence for kiln maintenance";
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact",
      origin: "explicit", confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null },
    [{ ...binding, role: "user", excerpt: rawText, occurredAtMs: 1 }], 2));
    const { createdTopics } = await store.file({ memoryId, revision }, {
      parentIds, newL1: { title: "Kiln maintenance", parentL2Ids: [], ...(newL2Title && { newL2Title }) },
    });
    return { id: createdTopics.find(({ level }) => level === "L1").id, memoryId,
      islandId: createdTopics.find(({ level }) => level === "L2")?.id };
  }

  async function cardTopic() {
    const address = { ...binding, sessionId: "guides", messageId: "guide" };
    await archive(address);
    const { memoryId, revision } = await store.save("Evidence for the kiln guide");
    const body = "Kiln maintenance stays on schedule.";
    const card = { id: "authored", scope, title: "Kiln guide", body, contentHash: "authored", origin: "manual", date: null,
      sourceMessage: null, sentences: [{ start: 0, end: body.length, source: address }],
      sourceMemories: [{ id: memoryId, revision }], stale: [] };
    assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
    const { indexRevision } = await store.snapshot();
    const { createdTopics } = await write(tx => placement.applyCardPlacement(tx, scope,
      { indexRevision, cards: [{ cardId: card.id, contentHash: card.contentHash }] },
      { items: [{ cardId: card.id, parentIds: [],
        newL1: { title: "Kiln guide topic", parentL2Ids: [], newL2Title: "Guides" } }] }));
    return { id: createdTopics.find(({ level }) => level === "L1").id,
      islandId: createdTopics.find(({ level }) => level === "L2").id,
      read: () => read(tx => documentCards.get(tx, scope, card.id)) };
  }

  async function mask(text = maskedText) {
    const digest = await hostedV1Digest(text);
    await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "mask", origin: "forget",
      kind: "text", mode: "exact", text: { digests: [digest], maskedSpans: 1 } }, block));
  }

  return {
    ...store, hiddenTopic, cardTopic, mask,
    join: (newTopicId, respond) => regroupTopics({
      uow, scope, placement, memories, newTopicIds: [newTopicId], gate: { async assertOpen() {} },
      model: { contextWindow: 8192, countTokens: () => 1, async call(_stage, request) { return respond(request); } },
    }),
  };
}

function group(title, topicIds, keepId = null) {
  return { keepId, title, topicIds, nameFrom: topicIds.slice(0, 1) };
}

function selectedRows({ topics, sources }, ids) {
  return { topics: topics.filter(({ id }) => ids.includes(id)),
    sources: sources.filter(({ topicId }) => ids.includes(topicId)) };
}

function withoutTopic(rows, id) {
  return { ...rows, topics: rows.topics.filter(topic => topic.id !== id),
    sources: rows.sources.filter(({ topicId }) => topicId !== id) };
}

async function seedRepair(store) {
  const forgotten = await store.topic("Old glaze notes", { newIsland: "Old glaze room" });
  await store.topic("Glaze samples", { parentIds: [forgotten.islandId] });
  await store.erase(forgotten.memoryId);
  return forgotten.islandId;
}

test("mask-only idle stays idle across three rebuilds and restores the same reads", async t => {
  const { store, rebuild, rows, removeMask } = await fixture(t);
  const frozen = await store.hiddenTopic("Workshop");
  await store.topic("Painting");
  await store.topic("Glazing");
  const original = await store.snapshot();
  const originalCatalog = await store.catalog();
  const before = await rows();
  await store.mask();

  let calls = 0;
  const results = [];
  for (let i = 0; i < 3; i++) {
    const next = await rebuild();
    results.push(await next.run(({ topics }) => {
      calls++;
      return { islands: [group("Unexpected island", topics.map(({ id }) => id))] };
    }));
  }
  assert.equal(calls, 0);
  assert.deepEqual(results, Array.from({ length: 3 }, () => ({ status: "idle", mode: "idle" })));
  assert.deepEqual(await rows(), before);

  const next = await rebuild();
  const masked = await next.snapshot();
  assert.deepEqual(masked.modeBasis.islands.filter(({ id }) => !masked.islands.some(island => island.id === id)),
    [{ id: frozen.islandId, named: true }]);
  assert.deepEqual(masked.islands, []);
  assert.ok(masked.topics.every(({ id, parentIds, members }) => id !== frozen.id && !parentIds.length && members === 1));
  assert.equal((await next.catalog()).items.find(({ id }) => id === frozen.islandId).title, null);
  await removeMask();
  const restored = await next.snapshot();
  assert.deepEqual(restored, { ...original, indexRevision: restored.indexRevision });
  const restoredCatalog = await next.catalog();
  assert.deepEqual(restoredCatalog, { ...originalCatalog, indexRevision: restoredCatalog.indexRevision });
  assert.deepEqual(await rows(), before);
});

test("a triggered full regroup preserves mixed-source frozen rows and can repair another island", async t => {
  const { store, rows, removeMask } = await fixture(t);
  const hidden = await store.hiddenTopic();
  const clear = await store.topic("Furnaces");
  const initial = await store.snapshot();
  await store.apply(initial.indexRevision, { mode: "full", islands: [group("Workshop", [hidden.id, clear.id])] });
  const frozen = (await store.snapshot()).islands[0].id;
  const extra = await store.topic("Workbench", { parentIds: [frozen] });
  const repair = await seedRepair(store);
  const original = await store.snapshot();
  const ids = [frozen, hidden.id, clear.id, extra.id];
  const before = await rows();
  assert.deepEqual(before.sources.filter(({ topicId }) => topicId === frozen).map(({ memoryId }) => memoryId).sort(),
    [hidden.memoryId, clear.memoryId].sort());

  await store.mask();
  const masked = await store.snapshot();
  assert.deepEqual(masked.modeBasis.islands.filter(({ id }) => !masked.islands.some(island => island.id === id)),
    [{ id: frozen, named: true }]);
  assert.deepEqual(masked.islands.map(({ id, title }) => [id, title]), [[repair, null]]);
  assert.ok(masked.topics.every(({ id }) => !ids.includes(id)));
  assert.deepEqual(await rows(), before);
  const result = await store.run(({ topics, islands }) => {
    assert.deepEqual(islands.map(({ title }) => title), [null]);
    assert.deepEqual(topics.map(({ title }) => title), ["Glaze samples"]);
    return { islands: [group("Glaze room", [topics[0].id], islands[0].id)] };
  });
  assert.deepEqual(result, { ...zero, status: "applied", mode: "full", islandsRenamed: 1 });
  const after = await rows();
  assert.deepEqual(selectedRows(after, ids), selectedRows(before, ids));
  assert.deepEqual(withoutTopic(after, repair), withoutTopic(before, repair));
  const repairSources = after.sources.filter(({ topicId }) => topicId === repair);
  assert.ok(repairSources.length);
  assert.ok(repairSources.every(({ memoryId }) => memoryId !== hidden.memoryId));
  assert.equal((await store.catalog()).items.find(({ id }) => id === frozen).title, null);

  const regrouped = await store.snapshot();
  const [visible] = regrouped.islands;
  const topicIds = regrouped.topics.filter(({ title, parentIds }) => title !== null && parentIds.includes(visible.id))
    .map(({ id }) => id);
  assert.deepEqual(await store.apply(regrouped.indexRevision, { mode: "full",
    islands: [group(visible.title, topicIds, visible.id)] }), zero);
  assert.deepEqual(await store.snapshot(), regrouped);
  assert.deepEqual(await rows(), after);

  await removeMask();
  const restored = await store.snapshot();
  assert.deepEqual(restored.islands.find(({ id }) => id === frozen), original.islands.find(({ id }) => id === frozen));
  assert.deepEqual(restored.topics.filter(({ id }) => ids.includes(id)), original.topics.filter(({ id }) => ids.includes(id)));
  assert.deepEqual(await rows(), after);
});

test("an original-lane forget still repairs an island while an unrelated marked fact is active", async t => {
  const { store, rows } = await fixture(t);
  await store.mask("The library contact is [REDACTED].");
  const repair = await seedRepair(store);
  const before = await store.snapshot();
  assert.equal(Object.hasOwn(before, "modeBasis"), false);
  assert.deepEqual(before.islands.map(({ id, title }) => [id, title]), [[repair, null]]);
  const result = await store.run(({ topics, islands }) => ({
    islands: [group("Glaze room", topics.map(({ id }) => id), islands[0].id)],
  }));
  assert.deepEqual(result, { ...zero, status: "applied", mode: "full", islandsRenamed: 1 });
  assert.equal((await rows()).topics.find(({ id }) => id === repair).title, "Glaze room");
});

test("a real full regroup preserves an island with a topic filed only by a masked authored card", async t => {
  const { store, rows, removeMask } = await fixture(t);
  const card = await store.cardTopic();
  const repair = await seedRepair(store);
  const original = await store.snapshot();
  const originalCard = await card.read();
  assert.ok(originalCard);
  const before = await rows();
  const ids = [card.id, card.islandId];
  await store.mask();

  const masked = await store.snapshot();
  assert.equal(await card.read(), null);
  assert.equal(masked.topics.some(({ id }) => id === card.id), false);
  assert.deepEqual(masked.modeBasis.islands.filter(({ id }) => !masked.islands.some(island => island.id === id)),
    [{ id: card.islandId, named: true }]);
  assert.deepEqual(masked.modeBasis.topics.find(({ id }) => id === card.id),
    { id: card.id, named: true, parentIds: [card.islandId], members: 1 });
  assert.ok(masked.islands.every(({ id }) => id !== card.islandId));
  assert.deepEqual(before.topics.find(({ id }) => id === card.id)?.parentIds, [card.islandId]);
  const result = await store.run(({ topics, islands }) => ({
    islands: [group("Glaze room", topics.map(({ id }) => id), islands.find(({ title }) => title === null).id)],
  }));
  assert.deepEqual(result, { ...zero, status: "applied", mode: "full", islandsRenamed: 1 });
  const after = await rows();
  assert.deepEqual(selectedRows(after, ids), selectedRows(before, ids));
  assert.deepEqual(withoutTopic(after, repair), withoutTopic(before, repair));
  assert.equal(after.topics.find(({ id }) => id === repair).title, "Glaze room");

  await removeMask();
  const restored = await store.snapshot();
  assert.deepEqual(await card.read(), originalCard);
  assert.deepEqual(restored.topics.find(({ id }) => id === card.id), original.topics.find(({ id }) => id === card.id));
  assert.deepEqual(restored.islands.find(({ id }) => id === card.islandId), original.islands.find(({ id }) => id === card.islandId));
  assert.deepEqual(await rows(), after);
});

test("a frozen title collision aborts all writes without leaving an empty island or topic", async t => {
  const { store, rows } = await fixture(t);
  const frozen = await store.hiddenTopic("Workshop");
  const clash = await store.topic("Kilns");
  const clear = await store.topic("Glazing");
  await store.mask();
  const before = await store.snapshot();
  assert.deepEqual(before.modeBasis.islands, [{ id: frozen.islandId, named: true }]);
  assert.deepEqual(before.modeBasis.topics.find(({ id }) => id === frozen.id),
    { id: frozen.id, named: true, parentIds: [frozen.islandId], members: 1 });
  const previous = await rows();
  const independent = group("Glaze room", [clear.id]);
  await assert.rejects(store.apply(before.indexRevision, { mode: "full", islands: [
    group("workshop", [clash.id]), independent,
  ] }), { code: "moc_title_conflict" });
  assert.deepEqual(await rows(), previous);
  assert.deepEqual(await store.snapshot(), before);

  const counts = await store.apply(before.indexRevision, { mode: "full", islands: [independent] });
  assert.deepEqual(counts, { ...zero, topicsChanged: 1, islandsCreated: 1 });
  const after = await rows();
  const added = after.topics.find(({ title }) => title === "Glaze room");
  assert.ok(added);
  assert.deepEqual(after.topics.filter(({ level }) => level === "L2").map(({ id }) => id).sort(),
    [frozen.islandId, added.id].sort());
  assert.deepEqual(after.topics.filter(({ level }) => level === "L1").map(({ id }) => id).sort(),
    [frozen.id, clash.id, clear.id].sort());
  assert.deepEqual(after.topics.find(({ id }) => id === clash.id).parentIds, []);
  assert.deepEqual(after.topics.find(({ id }) => id === clear.id).parentIds, [added.id]);
  assert.deepEqual(selectedRows(after, [frozen.id, frozen.islandId]), selectedRows(previous, [frozen.id, frozen.islandId]));
});

test("a frozen island still consumes a stored slot when a new topic joins", async t => {
  const { store: control, rebuild, rows } = await fixture(t);
  for (let i = 1; i < MAX_ISLANDS; i++) await control.topic("Subject " + i, { newIsland: "Room " + i });
  const fresh = await control.topic("Fresh topic");
  const requests = [];
  await control.join(fresh.id, request => {
    requests.push(request);
    return { assignments: [], newIsland: null };
  });

  const store = await rebuild();
  const frozen = await store.hiddenTopic("Workshop");
  await store.mask();
  const before = await rows();
  const rejected = await store.join(fresh.id, request => {
    requests.push(request);
    const topics = [request.input.topics[0].id];
    return { assignments: [], newIsland: { n: "Over cap", t: topics, h: topics } };
  });
  assert.deepEqual(rejected, {
    status: "failed", mode: "join", error: { code: "invalid_model_output", retryable: false },
  });
  assert.deepEqual(await rows(), before);
  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(requests[1]), JSON.stringify(requests[0]));
  assert.equal(requests[1].input.newIslands, 1);

  const result = await store.run(({ topics, islands, newIslands }) => {
    assert.equal(islands.length, MAX_ISLANDS - 1);
    assert.equal(newIslands, 1);
    return { assignments: [{ topicId: topics[0].id, islandIds: [islands[0].id] }] };
  }, [fresh.id]);
  assert.deepEqual(result, { ...zero, status: "applied", mode: "join", topicsChanged: 1 });
  const after = await rows();
  assert.equal(after.topics.filter(({ level }) => level === "L2").length, MAX_ISLANDS);
  assert.equal(after.topics.find(({ id }) => id === frozen.islandId).title, "Workshop");
  assert.equal(after.topics.find(({ id }) => id === fresh.id).parentIds.length, 1);
  const hiddenIds = [frozen.id, frozen.islandId];
  assert.deepEqual(selectedRows(after, hiddenIds), selectedRows(before, hiddenIds));
});

test("seeded regroup proposals preserve frozen and protected stored rows", async t => {
  const { store, rows } = await fixture(t);
  const member = await store.topic("Kiln schedules", { newIsland: "Records" });
  const frozen = await store.hiddenTopic("Workshop", [member.id]);
  const child = await store.topic("Workbench", { parentIds: [frozen.islandId] });
  const card = await store.cardTopic();
  for (const title of ["Clay", "Paint", "Glaze"]) await store.topic(title);
  const ids = [frozen.id, frozen.islandId, child.id, member.id, member.islandId, card.id, card.islandId];
  const before = await rows();
  await store.mask();
  const seed = 0x81c7e3d5;
  let state = seed;
  const next = limit => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
  const proposals = 128;
  const started = performance.now();
  let writes = 0;
  for (let i = 0; i < proposals; i++) {
    const snapshot = await store.snapshot();
    const omitted = new Set([frozen.islandId, member.islandId, card.islandId]);
    assert.deepEqual(snapshot.modeBasis.islands.filter(({ id }) => !snapshot.islands.some(row => row.id === id)),
      [...omitted].sort().map(id => ({ id, named: true })));
    assert.ok(snapshot.islands.every(({ id }) => !ids.includes(id)));
    assert.ok(snapshot.topics.every(({ id }) => !ids.includes(id)));
    const topics = snapshot.topics.filter(({ title }) => title !== null);
    const available = [null, ...snapshot.islands.map(({ id }) => id)];
    const groups = Array.from({ length: next(5) }, (_, j) => {
      const mask = 1 + next((1 << topics.length) - 1);
      const members = topics.filter((_, index) => mask & (1 << index)).map(({ id }) => id);
      const keepId = j === 0 ? available[next(available.length)] : null;
      const title = j === 0 && next(3) === 0 ? "workshop" : "Collection " + i + "-" + j;
      return group(title, members, keepId);
    });
    const previous = await rows();
    try {
      const counts = await store.apply(snapshot.indexRevision, { mode: "full", islands: groups,
        coveredTopicIds: topics.map(({ id }) => id) });
      writes += counts.topicsChanged;
    } catch (error) {
      assert.equal(error.code, "moc_title_conflict");
      assert.deepEqual(await rows(), previous, "colliding proposal " + i);
      assert.deepEqual(await store.snapshot(), snapshot);
    }
    const after = await rows();
    assert.deepEqual(selectedRows(after, ids), selectedRows(before, ids), "protected rows at proposal " + i);
    assert.deepEqual(after.memberships, before.memberships);
    assert.deepEqual(after.cardMemberships, before.cardMemberships);
    assert.ok(after.topics.filter(({ level }) => level === "L2").length <= MAX_ISLANDS);
  }
  assert.ok(writes > 0);
  t.diagnostic(`seed=0x${seed.toString(16)} proposals=${proposals} duration_ms=${(performance.now() - started).toFixed(1)}`);

  const snapshot = await store.snapshot();
  const protectedRows = await rows();
  const omittedIslands = [frozen.islandId, member.islandId, card.islandId];
  const omittedTopics = [frozen.id, child.id, member.id, card.id];
  state = seed;
  for (let i = 0; i < 128; i++) {
    const targetsIsland = next(2) === 0;
    const keepId = targetsIsland ? omittedIslands[next(omittedIslands.length)] : null;
    const topicId = targetsIsland ? snapshot.topics[next(snapshot.topics.length)].id
      : omittedTopics[next(omittedTopics.length)];
    await assert.rejects(store.apply(snapshot.indexRevision,
      { mode: "full", islands: [group("Invalid group", [topicId], keepId)] }), { code: "invalid_input" });
    assert.deepEqual(await rows(), protectedRows, "rejected proposal " + i);
    assert.deepEqual(await store.snapshot(), snapshot);
  }
});
