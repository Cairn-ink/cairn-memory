import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CoreError, placePendingBatch } from "../../core/src/index.mjs";

const digest = text => createHash("sha256").update(text).digest("hex");
const topicRetryAfterMs = 1_000;
const topicMaxAttempts = 3;

function memoryInput(text) {
  return {
    kind: "fact", origin: "explicit", text, textHash: "sha256:" + digest(text), confidence: 1,
    source: { kind: "mcp", client: null, sessionId: null },
    embedding: { model: "fixture", vector: [1, ...Array(1535).fill(0)] },
  };
}

async function fixture(t, open) {
  const scope = { owner: "owner", namespace: null };
  let time = 100;
  const { uow, memories, documentCards, placement } = await open(t, scope, {
    now: () => time, topicRetryAfterMs, topicMaxAttempts,
  });
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
  const offered = [];
  return {
    offered,
    advance(ms) { time += ms; },
    async seed() {
      const { id, revision } = await write(tx => memories.insert(tx, scope, memoryInput("Deployment checklist"), [], time));
      return { id, revision };
    },
    async edit({ id, revision }) {
      const updated = await write(tx => memories.replaceContent(tx, scope, id, revision,
        memoryInput("Updated deployment checklist"), null, time));
      return { id, revision: updated.revision };
    },
    batch(newL1) {
      return placePendingBatch({
        uow, scope, placement, memories,
        async classify({ memories }) {
          offered.push(memories.map(({ id, revision }) => ({ id, revision })));
          if (newL1 instanceof CoreError) throw newL1;
          return { items: memories.map(({ id }) => ({ memoryId: id, parentIds: [], ...(newL1 && { newL1 }) })) };
        },
      });
    },
    memoryCounts: () => read(tx => placement.memoryCounts(tx, scope)),
    pendingMemories: () => read(tx => placement.pending(tx, scope, { limit: 5 })),
    unfiledMemories: () => read(tx => placement.unfiled(tx, scope, { cursor: null, limit: 5 })),
    forMemory: id => read(tx => placement.forMemory(tx, scope, id)),
    async seedCard() {
      const card = {
        id: "card", scope, origin: "import", title: "Deployment checklist", body: "Inspect the release package.",
        contentHash: digest("Inspect the release package."), date: null, sourceMessage: null,
        sourceMemories: [], sentences: [], stale: [],
      };
      await write(tx => documentCards.put(tx, scope, card));
      return { cardId: card.id, contentHash: card.contentHash };
    },
    pendingCards: () => read(tx => placement.pendingCards(tx, scope, { limit: 5 })),
    unfileCard: guard => write(async tx => {
      const { indexRevision } = await placement.catalog(tx, scope, { cursor: null, limit: 1 });
      return placement.applyCardPlacement(tx, scope, { indexRevision, cards: [guard] }, {
        items: [{ cardId: guard.cardId, parentIds: [] }],
      });
    }),
    failCard: id => write(tx => placement.markCardsFailed(tx, scope, [id], "model_timeout")),
  };
}

const newL1 = { title: "Deployment checklists", parentL2Ids: [] };

export async function checkTopicReoffers(t, open) {
  await t.test("an unfiled memory can be filed on the next batch at the same revision", async t => {
    const f = await fixture(t, open);
    const memory = await f.seed();
    assert.deepEqual((await f.batch()).placed, [{ memoryId: memory.id, topicIds: [] }]);
    assert.deepEqual(await f.memoryCounts(), { memoryCount: 1, pending: 1 });
    const filed = await f.batch(newL1);
    assert.equal(filed.status, "applied");
    assert.equal(filed.createdTopics.length, 1);
    assert.deepEqual(await f.forMemory(memory.id), [filed.createdTopics[0].id]);
    assert.deepEqual(f.offered, [[memory], [memory]]);
    assert.deepEqual(await f.batch(), { status: "idle" });
  });

  await t.test("a memory unfiled twice is final even after the retry delay", async t => {
    const f = await fixture(t, open);
    const memory = await f.seed();
    assert.equal((await f.batch()).status, "applied");
    assert.equal((await f.batch()).status, "applied");
    assert.deepEqual(await f.memoryCounts(), { memoryCount: 1, pending: 0 });
    f.advance(topicRetryAfterMs);
    assert.deepEqual(await f.batch(), { status: "idle" });
    assert.deepEqual(f.offered, [[memory], [memory]]);
    assert.deepEqual(await f.forMemory(memory.id), []);
  });

  await t.test("a filed memory leaves the queue immediately", async t => {
    const f = await fixture(t, open);
    const memory = await f.seed();
    assert.equal((await f.batch(newL1)).status, "applied");
    assert.deepEqual(await f.batch(), { status: "idle" });
    assert.deepEqual(f.offered, [[memory]]);
  });

  await t.test("editing an unfiled memory starts a fresh pair of offers", async t => {
    const f = await fixture(t, open);
    const original = await f.seed();
    assert.equal((await f.batch()).status, "applied");
    f.advance(1);
    const edited = await f.edit(original);
    assert.equal(edited.revision, original.revision + 1);
    assert.equal((await f.batch()).status, "applied");
    assert.equal((await f.batch()).status, "applied");
    assert.deepEqual(await f.batch(), { status: "idle" });
    assert.deepEqual(f.offered, [[original], [edited], [edited]]);
  });

  await t.test("the first unfiled card reopens immediately and later results honor the delay and cap", async t => {
    const f = await fixture(t, open);
    const card = await f.seedCard();
    assert.deepEqual(await f.pendingCards(), [card]);
    await f.unfileCard(card);
    assert.deepEqual(await f.pendingCards(), [card]);
    await f.unfileCard(card);
    f.advance(topicRetryAfterMs - 1);
    assert.deepEqual(await f.pendingCards(), []);
    f.advance(1);
    assert.deepEqual(await f.pendingCards(), [card]);
    await f.unfileCard(card);
    f.advance(topicRetryAfterMs);
    assert.deepEqual(await f.pendingCards(), []);
  });

  await t.test("provider failures keep their delay and cap during a memory re-offer", async t => {
    const f = await fixture(t, open);
    const memory = await f.seed();
    const guard = { memoryId: memory.id, revision: memory.revision };
    const timeout = new CoreError("model_timeout");
    const checkUnfiled = async pending => {
      assert.deepEqual(await f.memoryCounts(), { memoryCount: 1, pending });
      const { count, items } = await f.unfiledMemories();
      assert.equal(count, 1);
      assert.deepEqual(items.map(({ id, revision }) => ({ id, revision })), [memory]);
      assert.deepEqual(await f.forMemory(memory.id), []);
    };

    assert.equal((await f.batch(timeout)).error.code, "model_timeout");
    f.advance(topicRetryAfterMs);
    assert.equal((await f.batch()).status, "applied");
    assert.deepEqual(await f.pendingMemories(), [guard]);
    await checkUnfiled(1);
    assert.equal((await f.batch(timeout)).error.code, "model_timeout");
    await checkUnfiled(1);
    f.advance(topicRetryAfterMs - 1);
    assert.deepEqual(await f.batch(), { status: "idle" });
    f.advance(1);
    assert.deepEqual(await f.pendingMemories(), [guard]);
    assert.equal((await f.batch(timeout)).error.code, "model_timeout");
    await checkUnfiled(0);
    f.advance(topicRetryAfterMs);
    assert.deepEqual(await f.batch(), { status: "idle" });
    assert.deepEqual(f.offered, [[memory], [memory], [memory], [memory]]);
  });

  await t.test("a provider failure suspends the immediate card re-offer", async t => {
    const f = await fixture(t, open);
    const card = await f.seedCard();
    await f.unfileCard(card);
    assert.deepEqual(await f.pendingCards(), [card]);
    await f.failCard(card.cardId);
    f.advance(topicRetryAfterMs - 1);
    assert.deepEqual(await f.pendingCards(), []);
    f.advance(1);
    assert.deepEqual(await f.pendingCards(), [card]);
  });
}
