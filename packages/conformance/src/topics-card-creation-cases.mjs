import { check, equal, rejects, row } from "./support.mjs";

/** @import { CardPlacementProposal, SourceLessDocumentCardRecord, TopicCardGuard, Tx } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

const page = { cursor: null, limit: 100 };
const hour = 3_600_000;

/** @param {CaseContext} ctx */
function fixture(ctx) {
  const scope = ctx.scope(null);
  const { uow, memories, placement, documentCards } = ctx.adapter;
  check(placement && documentCards, "Card placement ports are required");
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const write = fn => uow.run(scope.owner, {}, fn);
  const catalog = () => read(tx => placement.catalog(tx, scope, page));
  return {
    catalog,
    pending: () => read(tx => placement.pendingCards(tx, scope, { limit: 5 })),
    /** @param {string} id */
    topicsFor: id => read(tx => placement.forCard(tx, scope, id)),
    /** @param {string} id */
    members: id => read(tx => placement.members(tx, scope, id, page)),
    /** @param {string} id @param {string} [body] */
    async card(id, body = "Document " + id) {
      const contentHash = await ctx.hash(body);
      /** @type {SourceLessDocumentCardRecord} */
      const record = { id, scope, origin: "import", title: id, body, contentHash,
        date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
      await write(tx => documentCards.put(tx, scope, record));
      return { cardId: id, contentHash };
    },
    /** @param {TopicCardGuard[]} cards @param {CardPlacementProposal["items"]} items */
    async apply(cards, items) {
      const { indexRevision } = await catalog();
      return write(tx => placement.applyCardPlacement(tx, scope, { cards, indexRevision }, { items }));
    },
    /** @param {string} cardId */
    fail: cardId => write(tx => placement.markCardsFailed(tx, scope, [cardId], "model_timeout")),
    async seedTopics() {
      const input = await row(ctx, "Seed for an existing topic");
      const { id: memoryId, revision } = await uow.run(scope.owner, { pauseLock: true }, tx => memories.insert(tx, scope, input, [], 1));
      const { indexRevision } = await catalog();
      const { createdTopics: [, child] } = await write(tx => placement.applyPlacement(tx, scope, {
        indexRevision, memoryRevisions: [{ memoryId, revision }],
      }, { items: [{ memoryId, parentIds: [], newL1: { title: "Existing", parentL2Ids: [], newL2Title: "Overview" } }] }));
      return child;
    },
  };
}

/** @param {number} number @param {string} title @param {ConformanceCase["run"]} run @returns {ConformanceCase} */
const cardCase = (number, title, run) => ({ id: `T-TCARD-${number}`, title, needs: ["placement", "documentCards"], run });

/** @param {string} cardId @param {CardPlacementProposal["items"][number]["newL1"]} [newL1] */
const item = (cardId, newL1) => ({ cardId, parentIds: [], ...(newL1 && { newL1 }) });

export const TOPIC_CARD_CREATION_CASES = [
  cardCase(20, "a card opens a new L1", async ctx => {
    const store = fixture(ctx);
    const card = await store.card("guide");
    const { createdTopics, placed } = await store.apply([card], [item(card.cardId, { title: "Guide", parentL2Ids: [] })]);
    const [topic] = createdTopics;
    equal(createdTopics, [{ id: topic.id, title: "Guide", level: "L1", parentIds: [] }], "Creates one catalog topic");
    equal(placed, [{ cardId: card.cardId, topicIds: [topic.id] }], "Files the opening card");
    equal(await store.topicsFor(card.cardId), [topic.id], "Reads the persisted card membership");
  }),
  cardCase(21, "a card opens a new L1 under a new and an existing L2", async ctx => {
    const store = fixture(ctx);
    const first = await store.card("first");
    const second = await store.card("second");
    const { createdTopics: [parent, child] } = await store.apply([first], [item(first.cardId, {
      title: "Guide", parentL2Ids: [], newL2Title: "Reference",
    })]);
    equal([parent.level, parent.title, child.level, child.parentIds], ["L2", "Reference", "L1", [parent.id]], "Creates both levels and their edge");
    const { createdTopics: [sibling] } = await store.apply([second], [item(second.cardId, {
      title: "Manual", parentL2Ids: [parent.id],
    })]);
    equal(sibling.parentIds, [parent.id], "Links the second L1 to the existing L2");
    await rejects(() => store.apply([second], [item(second.cardId, { title: "Invalid child", parentL2Ids: [child.id] })]), "invalid_ref");
    equal((await store.members(parent.id)).items.map(({ id }) => id).sort(), [first.cardId, second.cardId], "Reads both cards through the L2");
  }),
  cardCase(22, "same-title topics coalesce within one card batch", async ctx => {
    const store = fixture(ctx);
    const first = await store.card("first");
    const second = await store.card("second");
    const { createdTopics, placed } = await store.apply([first, second], [
      item(first.cardId, { title: "Shared", parentL2Ids: [], newL2Title: "Reference" }),
      item(second.cardId, { title: "shared", parentL2Ids: [], newL2Title: "reference" }),
    ]);
    const [parent, child] = createdTopics;
    equal(createdTopics.length, 2, "Coalesces both L1 and L2");
    equal(child.parentIds, [parent.id], "Persists one edge");
    equal(placed.map(({ topicIds }) => topicIds), [[child.id], [child.id]], "Files both cards under the shared L1");
  }),
  cardCase(23, "an existing title rejects a card batch atomically", async ctx => {
    const store = fixture(ctx);
    const first = await store.card("first");
    const second = await store.card("second");
    const third = await store.card("third");
    await store.seedTopics();
    const before = await store.catalog();
    for (const collision of [{ title: "existing", parentL2Ids: [] }, { title: "New child", parentL2Ids: [], newL2Title: "overview" }]) {
      await rejects(() => store.apply([first, second, third], [
        item(first.cardId, { title: "Another", parentL2Ids: [], newL2Title: "New overview" }),
        item(second.cardId, collision), item(third.cardId),
      ]), "moc_title_conflict");
      equal(await store.catalog(), before, "No partial topics, edges, or index changes");
      equal((await store.pending()).length, 3, "No placement outcomes were written");
    }
  }),
  cardCase(24, "opening topics and filing a card advances the index once", async ctx => {
    const store = fixture(ctx);
    const card = await store.card("indexed");
    const before = (await store.catalog()).indexRevision;
    const { placed } = await store.apply([card], [item(card.cardId, { title: "Indexed", parentL2Ids: [], newL2Title: "Parent" })]);
    equal((await store.catalog()).indexRevision, before + 1, "One atomic index advance");
    await store.apply([card], [{ cardId: card.cardId, parentIds: placed[0].topicIds }]);
    equal((await store.catalog()).indexRevision, before + 1, "A filed replay is idempotent");
  }),
  cardCase(25, "unfiled outcomes back off, cap at three, and reset on a new hash", async ctx => {
    const { advanceClock } = ctx.harness;
    check(advanceClock, "A controllable clock is required");
    const store = fixture(ctx);
    const card = await store.card("retry");
    for (let attempt = 1; attempt <= 3; attempt++) {
      const before = (await store.catalog()).indexRevision;
      await store.apply([card], [item(card.cardId)]);
      equal((await store.catalog()).indexRevision, before, "Recording unfiled alone leaves the index unchanged");
      await advanceClock(hour - 60_000);
      equal(await store.pending(), [], "Unfiled stays out of the queue before the delay");
      await advanceClock(60_000);
      equal(await store.pending(), attempt < 3 ? [card] : [], "Retries become pending after the delay up to the cap");
    }
    const next = await store.card(card.cardId, "Updated content");
    equal(await store.pending(), [next], "A new hash is pending immediately");
    await store.apply([next], [item(next.cardId)]);
    await advanceClock(hour);
    equal(await store.pending(), [next], "The new hash has its own attempt budget");
    await store.apply([next], [item(next.cardId)]);
    const topic = await store.seedTopics();
    await store.apply([next], [{ cardId: next.cardId, parentIds: [topic.id] }]);
    await store.apply([next], [item(next.cardId)]);
    await advanceClock(hour);
    equal(await store.pending(), [next], "Filing also resets the unfiled attempt budget");
  }),
  cardCase(26, "eligible unfiled retries follow new cards and failed retries", async ctx => {
    const { advanceClock } = ctx.harness;
    check(advanceClock, "A controllable clock is required");
    const store = fixture(ctx);
    const unfiled = await store.card("a-unfiled");
    await store.apply([unfiled], [item(unfiled.cardId)]);
    await advanceClock(1);
    const failed = await store.card("b-failed");
    await store.fail(failed.cardId);
    await advanceClock(1);
    const fresh = await store.card("c-new");
    await advanceClock(hour);
    equal(await store.pending(), [failed, fresh, unfiled], "Unfiled retries come last, after the old queue order");
  }),
  cardCase(27, "a filed card never becomes pending at the same hash", async ctx => {
    const { advanceClock } = ctx.harness;
    check(advanceClock, "A controllable clock is required");
    const store = fixture(ctx);
    const card = await store.card("filed");
    const topic = await store.seedTopics();
    await store.apply([card], [{ cardId: card.cardId, parentIds: [topic.id] }]);
    await advanceClock(4 * hour);
    equal(await store.pending(), [], "A filed outcome stays out of the queue");
  }),
];
