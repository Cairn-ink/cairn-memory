import assert from "node:assert/strict";
import test from "node:test";
import { regroupTopics } from "@cairn-ink/core";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { coreDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { MAX_ISLANDS } from "../src/topics.mjs";
import { scratch, testAccess } from "./storage-fixtures.mjs";

async function fixture(t) {
  const file = scratch();
  let adapter, storage;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { file.remove(); }
  });
  const rebuild = async () => {
    await adapter?.close();
    storage = await openStorage(file.path);
    adapter = createSqliteAdapter(storage, { capabilities: { placement: true } });
    return helpers(adapter);
  };
  const rows = () => testAccess({ adapter, port: storage.port }, scope, {}, db => ({
    topics: db.prepare("SELECT * FROM cairn_topics ORDER BY id").all(),
    sources: db.prepare("SELECT * FROM cairn_topic_sources ORDER BY topic_id, memory_id").all(),
    outcomes: db.prepare("SELECT * FROM cairn_topic_outcomes ORDER BY memory_id").all(),
    memberships: db.prepare("SELECT * FROM cairn_topic_memberships ORDER BY memory_id, topic_id").all(),
    failures: db.prepare("SELECT * FROM cairn_topic_failures ORDER BY memory_id").all(),
    cardOutcomes: db.prepare("SELECT * FROM cairn_document_card_outcomes ORDER BY card_id").all(),
    cardMemberships: db.prepare("SELECT * FROM cairn_document_card_memberships ORDER BY card_id, topic_id").all(),
    cardFailures: db.prepare("SELECT * FROM cairn_document_card_failures ORDER BY card_id").all(),
    indexRevisions: db.prepare("SELECT * FROM cairn_index_revisions ORDER BY owner_id").all(),
    memories: db.prepare("SELECT * FROM cairn_memories ORDER BY id").all(),
    receipts: db.prepare("SELECT * FROM cairn_receipts ORDER BY 1, 2, 3").all(),
    raw: db.prepare("SELECT * FROM cairn_raw_messages ORDER BY 1, 2, 3").all(),
    facts: db.prepare("SELECT * FROM cairn_suppression_facts ORDER BY 1, 2, 3").all(),
  }));
  const hiddenRows = ({ topics, sources, outcomes, memberships }, { id, memoryId, islandId }) => ({
    topics: topics.filter(row => row.id === id || row.id === islandId),
    sources: sources.filter(row => row.topic_id === id || row.topic_id === islandId),
    outcomes: outcomes.filter(row => row.memory_id === memoryId),
    memberships: memberships.filter(row => row.memory_id === memoryId || row.topic_id === id),
  });
  return { rebuild, rows, hiddenRows, store: await rebuild() };
}

function islandRows({ topics }) {
  return topics.filter(({ level }) => level === "L2");
}

function topicRows({ topics }) {
  return topics.filter(({ level }) => level === "L1").map(row => ({ ...row, parentIds: JSON.parse(row.parent_ids) }));
}

const scope = { owner: "owner", namespace: null };
const hiddenTitle = "Kiln maintenance workshop";
const acceptedTitle = "Clay preparation";
const skippedTitle = "Glaze preparation";
const idle = { status: "idle", mode: "idle" };
const invalidJoin = { status: "failed", mode: "join", error: { code: "invalid_model_output", retryable: false } };

function helpers(adapter) {
  const { uow, memories, placement, raw, suppressions } = adapter;
  const store = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
  const write = action => uow.run(scope.owner, { pauseLock: true }, action);

  async function hideIsland() {
    const binding = { client: "fixture", sessionId: "source", messageId: "message" };
    const rawText = "The kiln contact is fixture@example.net.";
    const digest = "a".repeat(64);
    const archived = await write(tx => raw.archive(tx, { ...binding, scope, eventId: "archive", payloadDigest: digest },
      [{ id: binding.messageId, role: "user", content: rawText, occurredAtMs: 1 }]));
    assert.equal(archived.archived, 1);
    const text = "Evidence for kiln maintenance";
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact",
      origin: "explicit", confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null },
    [{ ...binding, role: "user", excerpt: rawText, occurredAtMs: 1 }], 2));
    const { createdTopics } = await store.file({ memoryId, revision },
      { parentIds: [], newL1: { title: "Kiln maintenance", parentL2Ids: [], newL2Title: hiddenTitle } });
    const mask = await hostedV1Digest("The kiln contact is [REDACTED].");
    await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "mask", origin: "forget",
      kind: "text", mode: "exact", text: { digests: [mask], maskedSpans: 1 } }, digest));
    return { id: createdTopics.find(({ level }) => level === "L1").id,
      islandId: createdTopics.find(({ level }) => level === "L2").id, memoryId };
  }

  return {
    ...store, hideIsland,
    run: (model, newTopicIds, onDiagnostic) => regroupTopics({
      uow, scope, placement, memories, model, newTopicIds, onDiagnostic, gate: { async assertOpen() {} },
    }),
  };
}

async function seedVisible(store, count, mode) {
  const visible = [];
  for (let i = 0; i < count; i++) visible.push(await store.topic("Child " + i, { newIsland: "Room " + i }));
  if (mode === "full") {
    // Ordinary forgetting triggers full regroup in both views and leaves the island populated.
    await store.topic("Replacement child", { parentIds: [visible[0].islandId] });
    await store.erase(visible[0].memoryId);
  }
  return visible;
}

function capture(respond) {
  const requests = [];
  const diagnostics = [];
  const model = { contextWindow: 8192, countTokens: () => 1, async call(stage, request) {
    assert.equal(stage, "regroup");
    requests.push(request);
    return respond(request);
  } };
  return { requests, diagnostics, model, onDiagnostic: event => diagnostics.push(event) };
}

async function rounds(t, label, selectStore, stub, firstIds, verifyRows = async () => {}) {
  const results = [];
  const calls = [];
  for (let round = 0; round < 3; round++) {
    const store = await selectStore();
    const sent = stub.requests.length;
    // Hosted placement only passes the topic IDs created in the current tick.
    results.push(await store.run(stub.model, round === 0 ? firstIds : [], stub.onDiagnostic));
    calls.push(stub.requests.length - sent);
    await verifyRows();
  }
  t.diagnostic(label + " calls " + calls.join(","));
  return { results, calls };
}

async function assertMaskedProjection(store, control, hidden) {
  const { indexRevision: _maskedRevision, modeBasis, ...masked } = await store.snapshot();
  const { indexRevision: _controlRevision, ...unmasked } = control;
  assert.equal(Object.hasOwn(unmasked, "modeBasis"), false);
  assert.deepEqual(masked, unmasked);
  assert.equal(modeBasis.islands.length, unmasked.islands.length + 1);
  assert.deepEqual(modeBasis.islands.find(({ id }) => id === hidden.islandId), { id: hidden.islandId, named: true });
}

for (const mode of ["full", "join"]) {
  test(mode + " request is identical with six visible islands and one hidden island", async t => {
    const { store: control, rebuild } = await fixture(t);
    await seedVisible(control, MAX_ISLANDS - 2, mode);
    const fresh = await control.topic("Fresh topic");
    const original = await control.snapshot();
    // Use the same stored visible rows to control alias ordering. The full proposal
    // references an unknown alias so it records diagnostics without changing the fixture.
    const respond = ({ input }) => {
      if (mode === "join") return { assignments: [], newIsland: null };
      const topic = input.topics[0].id;
      return { islands: [{ i: "unknown", n: "Unused title", t: [topic], h: [topic] }] };
    };
    const before = capture(respond);
    const ids = mode === "join" ? [fresh.id] : [];
    const controlResult = await control.run(before.model, ids, before.onDiagnostic);
    assert.equal(controlResult.mode, mode);
    assert.equal(controlResult.status, mode === "join" ? "applied" : "failed");
    assert.deepEqual(await control.snapshot(), original);

    const masked = await rebuild();
    const hidden = await masked.hideIsland();
    await assertMaskedProjection(masked, original, hidden);
    const after = capture(respond);
    const snapshot = await masked.snapshot();
    const maskedResult = await masked.run(after.model, ids, after.onDiagnostic);
    assert.deepEqual(await masked.snapshot(), snapshot);
    assert.equal(before.requests.length, 1);
    assert.equal(after.requests.length, 1);
    assert.equal(before.requests[0].input.islands.length, MAX_ISLANDS - 2);
    assert.equal(before.requests[0].input.newIslands, mode === "join" ? 1 : MAX_ISLANDS - 1);
    assert.equal(JSON.stringify([after.requests, after.diagnostics, maskedResult]),
      JSON.stringify([before.requests, before.diagnostics, controlResult]));
    const serialized = JSON.stringify([after.requests, after.diagnostics, maskedResult]);
    for (const secret of [hidden.id, hidden.islandId, hiddenTitle, "hiddenIslands", "modeBasis"]) {
      assert.equal(serialized.includes(secret), false);
    }
  });
}

test("join offers the visible slot and rejects creation at the stored limit across placement ticks", async t => {
  const { store: control, rebuild, rows } = await fixture(t);
  await seedVisible(control, MAX_ISLANDS - 1, "join");
  const fresh = await control.topic("Fresh topic");
  const original = await control.snapshot();
  const baseline = capture(() => ({ assignments: [], newIsland: null }));
  assert.equal((await control.run(baseline.model, [fresh.id], baseline.onDiagnostic)).mode, "join");

  const store = await rebuild();
  const hidden = await store.hideIsland();
  await assertMaskedProjection(store, original, hidden);
  const before = await rows();
  assert.equal(islandRows(before).length, MAX_ISLANDS);
  const respond = ({ input }) => {
    const topic = input.topics[0].id;
    return { assignments: [], newIsland: { n: "Over cap", t: [topic], h: [topic] } };
  };
  const unchanged = async () => assert.deepEqual(await rows(), before);
  const same = capture(respond);
  const sameRun = await rounds(t, "same store", () => store, same, [fresh.id], unchanged);
  assert.deepEqual(sameRun.results, [invalidJoin, idle, idle]);
  assert.equal(same.requests.length, 1);

  const rebuilt = capture(respond);
  const rebuiltRun = await rounds(t, "rebuilt store", rebuild, rebuilt, [fresh.id], unchanged);
  assert.deepEqual(rebuiltRun.results, [invalidJoin, idle, idle]);
  assert.ok(rebuiltRun.calls.every(count => count <= 1));
  assert.equal(baseline.requests.length, 1);
  assert.equal(baseline.requests[0].input.newIslands, 1);
  for (const request of [...same.requests, ...rebuilt.requests]) {
    assert.equal(JSON.stringify(request), JSON.stringify(baseline.requests[0]));
  }
});

test("full regroup skips one of eight proposed groups and preserves all hidden rows", async t => {
  const { store, rows, hiddenRows } = await fixture(t);
  const visible = await seedVisible(store, MAX_ISLANDS - 2, "full");
  const first = await store.topic("Clay", { text: "Clay preparation evidence" });
  const overflow = await store.topic("Glaze", { text: "Glaze preparation evidence" });
  const hidden = await store.hideIsland();
  const snapshot = await store.snapshot();
  const before = await rows();
  assert.equal(snapshot.islands.length, MAX_ISLANDS - 2);
  assert.equal(islandRows(before).length, MAX_ISLANDS - 1);
  const frozen = hiddenRows(before, hidden);
  assert.equal(frozen.topics.length, 2);
  assert.equal(frozen.outcomes.length, 1);
  assert.ok(frozen.topics.every(({ id }) => frozen.sources.some(({ topic_id }) => topic_id === id)));
  assert.deepEqual(JSON.parse(frozen.topics.find(({ id }) => id === hidden.id).parent_ids), [hidden.islandId]);
  assert.deepEqual(frozen.memberships.map(({ topic_id }) => topic_id), [hidden.id]);

  const stub = capture(({ input }) => {
    const group = (i, n, t) => ({ i, n, t, h: t.slice(0, 1) });
    const kept = input.islands.map(({ id, title, topicIds }) => group(id, title ?? "Repaired room", topicIds));
    const alias = title => input.topics.find(topic => topic.title === title).id;
    return { islands: [...kept, group(null, acceptedTitle, [alias(first.title)]),
      group(null, skippedTitle, [alias(overflow.title)])] };
  });
  const { results } = await rounds(t, "same store", () => store, stub, []);
  assert.deepEqual(results, [
    { status: "applied", mode: "full", topicsChanged: 2, islandsCreated: 1, islandsRenamed: 1, islandsDeleted: 0 },
    idle, idle,
  ]);
  assert.equal(stub.requests.length, 1);
  const after = await rows();
  const islands = islandRows(after);
  const topics = topicRows(after);
  assert.equal(islands.length, MAX_ISLANDS);
  assert.deepEqual(hiddenRows(after, hidden), frozen);
  assert.ok(islands.every(island => topics.some(topic => topic.parentIds.includes(island.id))));
  assert.equal(new Set(islands.map(({ title }) => title.toLowerCase())).size, islands.length);
  assert.ok(visible.every(({ islandId }) => islands.some(({ id }) => id === islandId)));
  assert.deepEqual(islands.filter(({ title }) => [acceptedTitle, skippedTitle].includes(title)).map(({ title }) => title),
    [acceptedTitle]);
  assert.deepEqual(topics.find(({ id }) => id === first.id).parentIds, [islands.find(({ title }) => title === acceptedTitle).id]);
  assert.deepEqual(topics.find(({ id }) => id === overflow.id).parentIds, [visible[0].islandId]);
  const { islands: shown, newIslands } = stub.requests[0].input;
  assert.equal(shown.filter(island => island.protected).length, 1);
  assert.equal(newIslands, MAX_ISLANDS - 1);
});
