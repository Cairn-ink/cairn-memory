import assert from "node:assert/strict";
import { test } from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { hostedV1Digest, regroupTopics } from "@cairn-ink/core";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { createSuppressionStore } from "../src/suppressions.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const personal = { owner: "studio", namespace: null };
const project = { ...personal, namespace: "project\0pottery" };
const privateExcerpt = "The spare keys are in the blue drawer.";
const privateTitle = "Key storage";

async function fixture(t, scope, { markedScope = scope, prepare = true } = {}) {
  const file = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { file.remove(); }
  });
  const storage = await openStorage(file.path);
  let time = 10;
  adapter = createSqliteAdapter(storage, { now: () => ++time, capabilities: { placement: true } });
  const { uow, placement, memories, raw } = adapter;
  const store = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
  const anchor = await store.topic("Supplies", { newIsland: "Studio operations" });

  // Record the fact without advancing the topic index or scrubbing the stored title.
  const ledger = { uow, suppressions: createSuppressionStore(storage.port, adapter.hashSessionKey) };
  async function forget(target, text, { marked = false } = {}) {
    const digest = await hostedV1Digest(text);
    const fact = { ...target, kind: "text", origin: "forget", mode: "exact", actionId: digest.value,
      text: { digests: [digest], ...(marked && { maskedSpans: 1 }) } };
    assert.equal((await seedFact(ledger, fact)).created, true);
  }
  await forget(markedScope, "The delivery code is [REDACTED].", { marked: true });

  async function fileReceipt(title, { excerpt, content, root }) {
    const address = { client: "fixture", sessionId: "studio", messageId: title };
    const text = "Notes about " + title;
    const { id: memoryId, revision } = await uow.run(scope.owner, {}, async tx => {
      if (content) {
        const messages = [{ id: title, role: "user", content, occurredAtMs: 1 }];
        const turn = { ...address, scope, eventId: title, payloadDigest: sha256(content) };
        if (root) {
          const original = { ...turn, scope: root, sessionId: "original", eventId: "original" };
          assert.equal((await raw.archive(tx, original, messages)).archived, 1);
          await raw.recordLineage(tx, original, messages);
        }
        assert.equal((await raw.archive(tx, turn, messages)).archived, 1);
      }
      return memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit",
        source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding: null,
      }, [{ ...address, role: "user", occurredAtMs: 1, excerpt }], 2);
    });
    const { createdTopics } = await store.file({ memoryId, revision },
      { parentIds: [], newL1: { title, parentL2Ids: [] } });
    return { id: createdTopics[0].id, title, memoryId, revision };
  }

  async function join(candidates, beforeApply) {
    const snapshots = [];
    const requests = [];
    let refreshed = false;
    const topics = { ...placement, async regroupSnapshot(tx, target) {
      const snapshot = await placement.regroupSnapshot(tx, target);
      snapshots.push(snapshot);
      if (tx.readOnly && requests.length) refreshed = true;
      return snapshot;
    } };
    if (!prepare) delete topics.prepareRegroupMasks;
    const result = await regroupTopics({
      scope, memories, placement: topics, newTopicIds: candidates.map(({ id }) => id),
      uow: { async run(owner, options, work) {
        if (!options.readOnly && !options.pauseLock && beforeApply) {
          assert.ok(refreshed, "Regroup refreshed the snapshot after the model request");
          await beforeApply();
          beforeApply = undefined;
        }
        return uow.run(owner, options, work);
      } },
      gate: { async assertOpen() {} },
      model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }, { startSend }) {
        return startSend(async () => {
          requests.push(input);
          return { assignments: input.topics.map(({ id }) => ({ t: id, p: [input.islands[0].id] })), newIsland: null };
        });
      } },
    });
    return { result, snapshots, requests };
  }
  return { store, anchor, forget, fileReceipt, join };
}

test("regroup keeps only the clear receipt in member counts, title evidence and the model request", async t => {
  const f = await fixture(t, personal);
  // Regroup reads the newest placement first. Give the clear receipt the later time.
  const hidden = await f.fileReceipt(privateTitle, { excerpt: privateExcerpt });
  const clear = await f.fileReceipt("Shelf space", { excerpt: "Trays go on the upper shelf." });
  assert.deepEqual((await f.store.members(hidden.id)).items.map(({ id }) => id), [hidden.memoryId]);
  await f.forget(personal, privateExcerpt);
  const { result, snapshots, requests } = await f.join([clear, hidden]);
  for (const { topics } of snapshots) {
    const shown = topics.find(({ id }) => id === clear.id);
    const withheld = topics.find(({ id }) => id === hidden.id);
    assert.equal(shown.members, 1);
    assert.equal(shown.title, clear.title);
    assert.deepEqual(shown.titleSources, [{ memoryId: clear.memoryId, revision: clear.revision }]);
    assert.equal(withheld.members, 0);
    assert.equal(withheld.title, null);
    assert.deepEqual(withheld.titleSources, []);
  }
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].topics.map(({ title, members }) => ({ title, members })), [{ title: clear.title, members: 1 }]);
  for (const value of [hidden.memoryId, hidden.title, privateExcerpt]) assert.ok(!JSON.stringify(requests).includes(value));
  assert.equal(result.status, "applied");
  assert.equal(result.topicsChanged, 1);
  assert.deepEqual((await f.store.members(hidden.id)).items, []);
  assert.deepEqual((await f.store.members(clear.id)).items.map(({ id }) => id), [clear.memoryId]);
  assert.deepEqual((await f.store.snapshot()).topics.find(({ id }) => id === clear.id).parentIds, [f.anchor.islandId]);
});

async function assertForgetBeforeApply(f, topic, beforeApply) {
  const before = await f.store.snapshot();
  const { result, requests } = await f.join([topic], beforeApply);
  assert.deepEqual(requests.map(input => input.topics.map(({ title }) => title)), [[topic.title]]);
  assert.deepEqual(result, { status: "failed", mode: "join", error: { code: "topic_index_moved", retryable: true } });
  const catalog = await f.store.catalog();
  assert.equal(catalog.indexRevision, before.indexRevision);
  const withheld = catalog.items.find(({ id }) => id === topic.id);
  assert.equal(withheld.title, null);
  assert.deepEqual(withheld.parentIds, []);
  const after = await f.store.snapshot();
  assert.equal(after.topics.find(({ id }) => id === topic.id)?.members ?? 0, 0);
  assert.ok(after.topics.every(({ titleSources }) => titleSources.every(({ memoryId }) => memoryId !== topic.memoryId)));
}

test("regroup rejects a proposed placement when the receipt excerpt is forgotten before apply", async t => {
  const f = await fixture(t, personal, { markedScope: project });
  const topic = await f.fileReceipt(privateTitle, { excerpt: privateExcerpt });
  await assertForgetBeforeApply(f, topic, () => f.forget(personal, privateExcerpt));
});

test("regroup rejects a proposed placement when a Raw receipt's original turn is forgotten before apply", async t => {
  const f = await fixture(t, project);
  // The forget denies the original address. The copied receipt must still consult its Raw ancestry.
  const topic = await f.fileReceipt(privateTitle, { content: privateExcerpt, root: personal });
  await assertForgetBeforeApply(f, topic, () => f.forget(personal, privateExcerpt));
});

test("regroup rejects a proposed placement when a new masked spelling hides the receipt before apply", async t => {
  // Without the optional preparation hook, the writer checks original text afresh and reuses only masked verdicts.
  const f = await fixture(t, personal, { prepare: false });
  const topic = await f.fileReceipt("Kiln contacts", { content: "The kiln contact is fixture@example.net." });
  await assertForgetBeforeApply(f, topic, () => f.forget(personal, "The kiln contact is [REDACTED].", { marked: true }));
});

test("a project regroup honors a local excerpt forget when the owner's only marked fact is elsewhere", async t => {
  const f = await fixture(t, project, { markedScope: personal });
  const topic = await f.fileReceipt(privateTitle, { excerpt: privateExcerpt });
  await f.forget(personal, privateExcerpt);
  await assertForgetBeforeApply(f, topic, () => f.forget(project, privateExcerpt));
});
