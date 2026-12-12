import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const probe = { comparisons: 0, disabled: false };
const probeKey = Symbol.for("cairn.sqlite.regroup-mask-test");
globalThis[probeKey] = probe;
const cacheUrl = new URL("../src/masked-read.mjs", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/privacy/withholds.mjs") && url !== cacheUrl) return loaded;
    const source = Buffer.from(loaded.source).toString();
    const access = `globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(probeKey))})]`;
    if (url === cacheUrl) return { ...loaded, source: source
      .replace("get(owner, key) {", `get(owner, key) { if (${access}.disabled) return;`)
      .replace("set(owner, key, verdict) {", `set(owner, key, verdict) { if (${access}.disabled) return;`) };
    const comparison = "const outcome = await compare(texts, legacyTexts, inputs, skips);";
    assert.ok(source.includes(comparison));
    return { ...loaded, source: source.replace(comparison, `${access}.comparisons++; ${comparison}`) };
  },
});
const [{ createSqliteAdapter }, { openStorage }, { scratch, seedFact, sha256 }, { topicRegroupFixture },
  { contextReadTestService }, { regroupTopics }, { hostedV1Digest }] = await Promise.all([
  import("../src/adapter.mjs"), import("../src/schema/open.mjs"), import("./storage-fixtures.mjs"),
  import("@cairn-ink/conformance/topics-regroup"), import("@cairn-ink/conformance/context-read"),
  import("@cairn-ink/core"), import("../../core/src/privacy/fingerprint.mjs"),
]).finally(() => hooks.deregister());

const scope = { owner: "fixture", namespace: null };
const author = { kind: "mcp", client: null, sessionId: null };
const originalSentence = "The kiln log records firing times on every shift.";
const rawText = originalSentence + " The kiln contact is fixture@example.net.";
const maskedText = "The kiln contact is [REDACTED].";
const unrelatedMark = "The studio supervisor is [REDACTED].";
const address = messageId => ({ client: "fixture", sessionId: "workshop", messageId });

async function fixture(t) {
  const file = scratch();
  const storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: {
    placement: true, contextRead: true, contextRawRead: true, documentCards: true,
  } });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  const { uow, placement, raw, memories, documentCards } = adapter;
  const store = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);
  const snapshot = (locked = false) => (locked ? write : read)(tx => placement.regroupSnapshot(tx, scope));
  async function archive(messageId, content) {
    assert.equal((await write(tx => raw.archive(tx,
      { ...address(messageId), scope, eventId: messageId, payloadDigest: "a".repeat(64) },
      [{ id: messageId, role: "user", content, occurredAtMs: 1 }]))).archived, 1);
  }
  async function fileReceipt(text, messageId, item) {
    const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, {
      text, textHash: "sha256:" + sha256(text), source: author, origin: "explicit", kind: "fact", confidence: 1,
      embedding: null,
    }, [{ ...address(messageId), role: "user", occurredAtMs: 1 }], 2));
    await store.file({ memoryId, revision }, item);
  }
  const topic = await store.topic("Kiln upkeep", { newIsland: "Workshop" });
  await archive("log", rawText);
  await fileReceipt("Maintenance records live in a separate binder.", "log", { parentIds: [topic.id] });
  async function mark(text) {
    const digest = await hostedV1Digest(text);
    await seedFact(adapter, { ...scope, actionId: "mark:" + digest.value, origin: "forget", kind: "text",
      mode: "exact", text: { digests: [digest], maskedSpans: 1 } });
  }
  async function forgetSource() {
    const { client, sessionId } = address("log");
    const { id } = await write(tx => memories.insert(tx, scope, {
      text: originalSentence, textHash: "sha256:" + sha256(originalSentence), kind: "fact", confidence: 1,
      source: { ...author, client, sessionId }, origin: "explicit", embedding: null,
    }, [], 3));
    assert.equal((await contextReadTestService(adapter).forget(scope, id, author)).status, "forgotten");
    assert.deepEqual((await read(tx => raw.listRaw(tx, { owner: scope.owner, namespaces: [null] },
      { cursor: null, limit: 10 }))).items, []);
  }
  async function fileCard() {
    await archive("rota", "The duty rota is pinned to the wall.");
    const body = "A separate duty checklist is posted by the rota.";
    const { memoryId, revision } = await store.save("The evening shift uses its own checklist.");
    const card = { id: "duty-checklist", contentHash: "sha256:" + sha256(body), scope, origin: "manual",
      title: "Duty checklist", body, date: null, sourceMessage: null, sourceMemories: [{ id: memoryId, revision }],
      sentences: [{ start: 0, end: body.length, source: address("rota") }], stale: [] };
    assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
    const { indexRevision } = await snapshot();
    await write(tx => placement.applyCardPlacement(tx, scope, { indexRevision, cards: [{ cardId: card.id, contentHash: card.contentHash }] },
      { items: [{ cardId: card.id, parentIds: [], newL1: { title: card.title, parentL2Ids: [] } }] }));
  }
  return { topic, snapshot, mark, archive, fileReceipt, forgetSource, fileCard };
}

function assertProtected(snapshot, topic) {
  assert.equal(snapshot.topics.find(({ id }) => id === topic.id), undefined);
  assert.equal(snapshot.islands.find(({ id }) => id === topic.islandId), undefined);
  assert.deepEqual(snapshot.modeBasis.topics.find(({ id }) => id === topic.id),
    { id: topic.id, named: true, parentIds: [topic.islandId], members: 2 });
}

test("the SQLite writer reuses unchanged masked verdicts for member, title and card evidence", async t => {
  const f = await fixture(t);
  await f.archive("inventory", "The storekeeper uses the inventory binder.");
  await f.fileReceipt("We stock replacement pieces in the cabinet.", "inventory",
    { parentIds: [], newL1: { title: "Replacement pieces", parentL2Ids: [] } });
  await f.fileCard();
  await f.mark(unrelatedMark);
  probe.comparisons = 0;
  const first = await f.snapshot();
  assert.ok(first.topics.some(({ title, members }) => title === "Duty checklist" && members === 1));
  assert.ok(probe.comparisons >= 4, "member Raw, title Raw, card Raw and card text");
  probe.comparisons = 0;
  assert.equal(JSON.stringify(await f.snapshot(true)), JSON.stringify(first));
  assert.equal(probe.comparisons, 0);
});

test("a new marked fact invalidates the SQLite comparison and protects the newly hidden member", async t => {
  const f = await fixture(t);
  await f.mark(unrelatedMark);
  assert.equal((await f.snapshot()).topics.find(({ id }) => id === f.topic.id).members, 2);
  await f.mark(maskedText);
  probe.comparisons = 0;
  await assert.rejects(() => f.snapshot(true), { code: "topic_index_moved" });
  assert.equal(probe.comparisons, 0);
  const refreshed = await f.snapshot();
  assertProtected(refreshed, f.topic);
  assert.ok(probe.comparisons > 0);
  probe.comparisons = 0;
  assert.deepEqual(await f.snapshot(true), refreshed);
  assert.equal(probe.comparisons, 0);
});

test("the SQLite writer rechecks original visibility after an ordinary source forget", async t => {
  const f = await fixture(t);
  await f.mark(maskedText);
  assertProtected(await f.snapshot(), f.topic);
  await f.forgetSource();
  const locked = await f.snapshot(true);
  assert.equal(locked.modeBasis, undefined);
  assert.equal(locked.topics.find(({ id }) => id === f.topic.id).members, 1);
  probe.disabled = true;
  try {
    assert.equal(JSON.stringify(await f.snapshot(true)), JSON.stringify(locked));
  } finally {
    probe.disabled = false;
  }
});

test("the SQLite verdict cache recomputes evicted entries and evicts whole owners", async () => {
  const { cachedMaskVerdict, createRegroupMaskReads, REGROUP_MASK_ENTRIES, REGROUP_MASK_OWNERS } = await import(cacheUrl);
  const reads = createRegroupMaskReads(() => { throw Object.assign(new Error("topic_index_moved"), { code: "topic_index_moved" }); }, () => false);
  const cache = reads.forTransaction({ readOnly: true });
  const locked = reads.forTransaction({ readOnly: false });
  let evaluations = 0;
  const compare = async () => { evaluations++; return "masked"; };
  await cachedMaskVerdict(cache, "first", "oldest", compare);
  for (let i = 0; i < REGROUP_MASK_ENTRIES; i++) cache.set("first", String(i), "clear");
  await assert.rejects(() => cachedMaskVerdict(locked, "first", "oldest", compare), { code: "topic_index_moved" });
  assert.equal(evaluations, 1);
  assert.equal(await cachedMaskVerdict(cache, "first", "oldest", compare), "masked");
  assert.equal(await cachedMaskVerdict(locked, "first", "oldest", compare), "masked");
  assert.equal(evaluations, 2);
  assert.equal(locked.get("first", String(REGROUP_MASK_ENTRIES - 1)), "clear");
  for (let i = 0; i < REGROUP_MASK_OWNERS; i++) cache.set("owner-" + i, "current", "clear");
  await assert.rejects(() => cachedMaskVerdict(locked, "first", "oldest", compare), { code: "topic_index_moved" });
  await assert.rejects(() => cachedMaskVerdict(locked, "first", String(REGROUP_MASK_ENTRIES - 1), compare), { code: "topic_index_moved" });
  assert.equal(evaluations, 2);
});
