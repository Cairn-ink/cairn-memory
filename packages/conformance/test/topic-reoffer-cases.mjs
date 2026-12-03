import assert from "node:assert/strict";
import { createHash } from "node:crypto";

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

async function fixture(t, open, { CoreError, placePendingBatch, placePendingCardsBatch }) {
  const scope = { owner: "owner", namespace: null };
  let time = 100;
  const { uow, memories, documentCards, placement, fence } = await open(t, scope, {
    now: () => time, topicRetryAfterMs, topicMaxAttempts,
  });
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
  const offered = [];
  const offeredCards = [];
  return {
    offered,
    offeredCards,
    advance(ms) { time += ms; },
    async seed(text = "Deployment checklist") {
      const { id, revision } = await write(tx => memories.insert(tx, scope, memoryInput(text), [], time));
      return { id, revision };
    },
    async edit({ id, revision }) {
      const updated = await write(tx => memories.replaceContent(tx, scope, id, revision,
        memoryInput("Updated deployment checklist"), null, time));
      return { id, revision: updated.revision };
    },
    batch(newL1, beforeAnswer, selectedId) {
      return placePendingBatch({
        uow, scope, memories,
        placement: selectedId === undefined ? placement : {
          ...placement,
          async pending(tx, scope, query) {
            return (await placement.pending(tx, scope, query)).filter(({ memoryId }) => memoryId === selectedId);
          },
        },
        async classify({ memories }) {
          offered.push(memories.map(({ id, revision }) => ({ id, revision })));
          await beforeAnswer?.();
          if (newL1 instanceof CoreError) throw newL1;
          return { items: memories.map(({ id }) => ({ memoryId: id, parentIds: [], ...(newL1 && { newL1 }) })) };
        },
      });
    },
    memoryCounts: () => read(tx => placement.memoryCounts(tx, scope)),
    pendingMemories: () => read(tx => placement.pending(tx, scope, { limit: 5 })),
    unfiledMemories: () => read(tx => placement.unfiled(tx, scope, { cursor: null, limit: 5 })),
    forMemory: id => read(tx => placement.forMemory(tx, scope, id)),
    async seedCard(id = "card") {
      const card = {
        id, scope, origin: "import", title: "Deployment checklist", body: "Inspect the release package.",
        contentHash: digest("Inspect the release package."), date: null, sourceMessage: null,
        sourceMemories: [], sentences: [], stale: [],
      };
      await write(tx => documentCards.put(tx, scope, card));
      return { cardId: card.id, contentHash: card.contentHash };
    },
    pendingCards: () => read(tx => placement.pendingCards(tx, scope, { limit: 5 })),
    cardBatch(error, beforeAnswer, selectedId) {
      return placePendingCardsBatch({
        uow, scope, documentCards, fence,
        placement: selectedId === undefined ? placement : {
          ...placement,
          pendingCards: (tx, scope, query) => placement.pendingCards(tx, scope, { ...query, cardIds: [selectedId] }),
        },
        async classify({ cards }) {
          offeredCards.push(cards.map(({ cardId, contentHash }) => ({ cardId, contentHash })));
          await beforeAnswer?.();
          if (error) throw error;
          return { items: cards.map(({ cardId }) => ({ cardId, parentIds: [] })) };
        },
      });
    },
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

export async function checkTopicReoffers(t, core, open) {
  const { CoreError } = core;
  const openFixture = t => fixture(t, open, core);
  await t.test("an unfiled memory can be filed on the next batch at the same revision", async t => {
    const f = await openFixture(t);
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
    const f = await openFixture(t);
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
    const f = await openFixture(t);
    const memory = await f.seed();
    assert.equal((await f.batch(newL1)).status, "applied");
    assert.deepEqual(await f.batch(), { status: "idle" });
    assert.deepEqual(f.offered, [[memory]]);
  });

  await t.test("editing an unfiled memory starts a fresh pair of offers", async t => {
    const f = await openFixture(t);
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
    const f = await openFixture(t);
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
    const f = await openFixture(t);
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
    const f = await openFixture(t);
    const card = await f.seedCard();
    await f.unfileCard(card);
    assert.deepEqual(await f.pendingCards(), [card]);
    await f.failCard(card.cardId);
    f.advance(topicRetryAfterMs - 1);
    assert.deepEqual(await f.pendingCards(), []);
    f.advance(1);
    assert.deepEqual(await f.pendingCards(), [card]);
  });

  for (const [answer, error] of [
    ["unfiled", undefined],
    ["invalid_model_output", new CoreError("invalid_model_output")],
  ]) {
    await t.test(`a stale ${answer} memory batch leaves exactly one re-offer`, async t => {
      const f = await openFixture(t);
      const memory = await f.seed();
      const placed = [{ memoryId: memory.id, topicIds: [] }];
      const late = await f.batch(error, async () => {
        assert.deepEqual((await f.batch()).placed, placed);
      });

      assert.deepEqual(await f.pendingMemories(), [{ memoryId: memory.id, revision: memory.revision }]);
      assert.equal(late.status, "failed");
      assert.equal(late.error.code, error?.code ?? "revision_conflict");
      assert.deepEqual((await f.batch()).placed, placed);
      assert.deepEqual(await f.batch(), { status: "idle" });
      assert.deepEqual(f.offered, [[memory], [memory], [memory]]);
    });

    await t.test(`a stale ${answer} card batch leaves the immediate reopen due`, async t => {
      const f = await openFixture(t);
      const card = await f.seedCard();
      const placed = [{ cardId: card.cardId, topicIds: [] }];
      const late = await f.cardBatch(error, async () => {
        assert.deepEqual((await f.cardBatch()).placed, placed);
      });

      assert.deepEqual(await f.pendingCards(), [card]);
      assert.equal(late.status, "failed");
      assert.equal(late.error.code, error?.code ?? "revision_conflict");
      assert.deepEqual((await f.cardBatch()).placed, placed);
      assert.deepEqual(await f.cardBatch(), { status: "idle" });
      assert.deepEqual(f.offeredCards, [[card], [card], [card]]);
    });
  }

  for (const kind of ["memory", "card"]) {
    await t.test(`a stale ${kind} offer leaves a fresh batchmate eligible for apply or failure`, async t => {
      const f = await openFixture(t);
      const isCard = kind === "card";
      const seed = isCard ? f.seedCard : f.seed;
      const batch = isCard ? f.cardBatch : f.batch;
      const pending = isCard ? f.pendingCards : f.pendingMemories;
      const target = await seed("first");
      const batchmate = await seed("second");
      const key = isCard ? "cardId" : "memoryId";
      const id = row => isCard ? row.cardId : row.id;

      const partial = await batch(undefined, async () => {
        assert.equal((await batch(undefined, undefined, id(target))).status, "applied");
      });
      assert.deepEqual(partial, {
        status: "applied", placed: [{ [key]: id(batchmate), topicIds: [] }], createdTopics: [],
        stale: [{ [key]: id(target), code: "revision_conflict" }],
      });

      const failure = new CoreError("invalid_model_output");
      assert.equal((await batch(failure, async () => {
        assert.equal((await batch(undefined, undefined, id(target))).status, "applied");
      })).error.code, failure.code);
      assert.deepEqual(await pending(), []);
      if (isCard) {
        f.advance(topicRetryAfterMs);
        assert.deepEqual(await pending(), [target]);
      } else {
        assert.deepEqual(await f.memoryCounts(), { memoryCount: 2, pending: 1 });
      }
    });
  }
}
