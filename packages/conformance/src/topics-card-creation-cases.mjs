import { coreDigest, factIncarnationBody, placePendingCards, placePendingCardsBatch } from "@cairn-ink/core";
import { check, equal, rejects, row } from "./support.mjs";

/** @import { CardPlacementProposal, SourceLessDocumentCardRecord, TopicCardGuard, Tx } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

const page = { cursor: null, limit: 100 };
const hostedPage = /** @type {const} */ ({ ...page, projection: "hosted" });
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
  /** @param {string} text */
  async function memory(text) {
    const input = await row(ctx, text);
    const { id, revision } = await uow.run(scope.owner, { pauseLock: true },
      tx => memories.insert(tx, scope, input, [], 1));
    return { id, revision };
  }
  return {
    catalog, memory, read, write, placement, scope,
    list: () => read(tx => placement.list(tx, scope, page)),
    pending: () => read(tx => placement.pendingCards(tx, scope, { limit: 5 })),
    /** @param {string} id */
    topicsFor: id => read(tx => placement.forCard(tx, scope, id)),
    /** @param {string} id */
    members: id => read(tx => placement.members(tx, scope, id, page)),
    /** @param {string} id */
    hostedMembers: id => read(tx => placement.members(tx, scope, id, hostedPage)),
    /** @param {string} id @param {string} [body] @param {SourceLessDocumentCardRecord["sourceMemories"]} [sourceMemories] */
    async card(id, body = "Document " + id, sourceMemories = []) {
      const contentHash = await ctx.hash(body);
      /** @type {SourceLessDocumentCardRecord} */
      const record = { id, scope, origin: "import", title: id, body, contentHash,
        date: null, sourceMessage: null, sourceMemories, sentences: [], stale: [] };
      await write(tx => documentCards.put(tx, scope, record));
      return { cardId: id, contentHash };
    },
    /** @param {string} id */
    async sourcedCard(id) {
      const source = await memory("Source for " + id);
      return this.card(id, undefined, [source]);
    },
    /** @param {TopicCardGuard[]} cards @param {CardPlacementProposal["items"]} items */
    async apply(cards, items) {
      const { indexRevision } = await catalog();
      return write(tx => placement.applyCardPlacement(tx, scope, { cards, indexRevision }, { items }));
    },
    /** @param {string} cardId */
    fail: cardId => write(tx => placement.markCardsFailed(tx, scope, [cardId], "model_timeout")),
    /** @param {string} cardId */
    drop: cardId => write(tx => placement.dropCard(tx, scope, cardId)),
    /** @param {string} memoryId */
    forget: memoryId => uow.run(scope.owner, { pauseLock: true }, tx => memories.erase(tx, scope, memoryId)),
    /** @param {{id: string, revision: number}} source */
    async revise({ id, revision }) {
      const input = await row(ctx, "Updated source text");
      return uow.run(scope.owner, { pauseLock: true },
        tx => memories.replaceContent(tx, scope, id, revision, input, null, 2));
    },
    async seedTopics() {
      const { id: memoryId, revision } = await memory("Seed for an existing topic");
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
    const card = await store.sourcedCard("guide");
    const { createdTopics, placed } = await store.apply([card], [item(card.cardId, { title: "Guide", parentL2Ids: [] })]);
    const [topic] = createdTopics;
    equal(createdTopics, [{ id: topic.id, title: "Guide", level: "L1", parentIds: [] }], "Creates one catalog topic");
    equal(placed, [{ cardId: card.cardId, topicIds: [topic.id] }], "Files the opening card");
    equal(await store.topicsFor(card.cardId), [topic.id], "Reads the persisted card membership");
  }),
  cardCase(21, "a card opens a new L1 under a new and an existing L2", async ctx => {
    const store = fixture(ctx);
    const first = await store.sourcedCard("first");
    const second = await store.sourcedCard("second");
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
    const first = await store.sourcedCard("first");
    const second = await store.sourcedCard("second");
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
    const first = await store.sourcedCard("first");
    const second = await store.sourcedCard("second");
    const third = await store.sourcedCard("third");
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
    const card = await store.sourcedCard("indexed");
    const before = (await store.catalog()).indexRevision;
    const { placed } = await store.apply([card], [item(card.cardId, { title: "Indexed", parentL2Ids: [], newL2Title: "Parent" })]);
    equal((await store.catalog()).indexRevision, before + 1, "One atomic index advance");
    await store.apply([card], [{ cardId: card.cardId, parentIds: placed[0].topicIds }]);
    equal((await store.catalog()).indexRevision, before + 1, "A filed replay is idempotent");
  }),
  cardCase(25, "unfiled outcomes reopen once, then back off, cap at three, and reset on a new hash", async ctx => {
    const { advanceClock } = ctx.harness;
    check(advanceClock, "A controllable clock is required");
    const store = fixture(ctx);
    const card = await store.card("retry");
    for (let attempt = 1; attempt <= 3; attempt++) {
      const before = (await store.catalog()).indexRevision;
      await store.apply([card], [item(card.cardId)]);
      equal((await store.catalog()).indexRevision, before, "Recording unfiled alone leaves the index unchanged");
      if (attempt === 1) {
        equal(await store.pending(), [card], "The first unfiled result reopens immediately");
        continue;
      }
      await advanceClock(hour - 60_000);
      equal(await store.pending(), [], "Later unfiled results stay out of the queue before the delay");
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
    equal(await store.pending(), [], "Filing preserves the unfiled attempt budget at the same hash");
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
  cardCase(28, "card-opened L1 and L2 titles are visible while their memory sources are live", async ctx => {
    const store = fixture(ctx);
    const card = await store.sourcedCard("live");
    const { createdTopics: [parent, child] } = await store.apply([card], [item(card.cardId, {
      title: "Live guide", parentL2Ids: [], newL2Title: "Live reference",
    })]);
    for (const { items } of [await store.catalog(), await store.list()]) {
      equal(items.map(({ id, title }) => [id, title]), [[child.id, child.title], [parent.id, parent.title]],
        "Both persisted title projections must show the titles");
    }
  }),
  cardCase(29, "forgetting a source of any card hides both titles in the map and the model catalog", async ctx => {
    const store = fixture(ctx);
    const { scope, placement, read } = store;
    const source = await store.memory("A source shared by both cards");
    const removed = await store.memory("A source of the card that did not open a title");
    const opener = await store.card("opener", undefined, [source]);
    const other = await store.card("other", undefined, [source, removed]);
    const observer = await store.card("observer");
    const { createdTopics: [parent, child] } = await store.apply([opener, other], [
      item(opener.cardId, { title: "Opened guide", parentL2Ids: [], newL2Title: "Opened reference" }),
      item(other.cardId),
    ]);
    await store.apply([observer], [{ cardId: observer.cardId, parentIds: [child.id] }]);
    equal((await store.hostedMembers(child.id)).topic.title, child.title, "A visible card preserves the hosted header title");
    const before = (await store.catalog()).indexRevision;
    await store.forget(removed.id);
    const catalog = await store.catalog();
    check(catalog.indexRevision > before, "Forgetting a title source must advance the index");
    for (const { items } of [catalog, await store.list()]) {
      equal(items.map(({ id, title }) => [id, title]), [[child.id, null], [parent.id, null]], "Both titles must be hidden");
    }
    equal(await store.topicsFor(observer.cardId), [child.id], "An unrelated card's membership is retained");
    equal((await store.hostedMembers(child.id)).topic.title, null, "A forgotten source masks the hosted title despite a visible card");
    const annotations = await read(tx => placement.forCards?.(tx, scope, [observer.cardId]) ?? Promise.resolve(undefined));
    if (annotations) equal(annotations, [{ cardId: observer.cardId, topics: [{ id: child.id, title: null }] }],
      "Card annotations use the same title masking");

    const documentCards = ctx.adapter.documentCards;
    check(documentCards, "Document cards are required");
    const candidate = await store.sourcedCard("pending");
    const result = await placePendingCards({
      ...ctx.adapter, scope, placement, documentCards, gate: { async assertOpen() {} },
      model: { model: "scripted", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }) {
        const request = /** @type {import("@cairn-ink/core").ClassificationInput} */ (input);
        equal(request.map.map(({ moc }) => moc.title), [null, null], "The model only sees masked titles");
        return { items: request.memories.map(({ id }) => ({ memoryId: id, parentIds: [] })) };
      } },
    });
    check(result.status === "applied" && result.placed.some(({ cardId }) => cardId === candidate.cardId),
      "The subsequent classification must complete");
  }),
  cardCase(30, "one source-less card prevents topic creation for the whole batch", async ctx => {
    const store = fixture(ctx);
    const sourced = await store.sourcedCard("sourced");
    const sourceLess = await store.card("source-less");
    const before = await store.catalog();
    await rejects(() => store.apply([sourced, sourceLess], [
      item(sourced.cardId, { title: "Unproven guide", parentL2Ids: [] }), item(sourceLess.cardId),
    ]), "revision_conflict");
    equal(await store.catalog(), before, "A rejected batch makes no topic or index changes");
    equal((await store.pending()).length, 2, "Both cards stay pending");
  }),
  cardCase(31, "failed retries of unfiled cards cool down and exhaust separately from unfiled outcomes", async ctx => {
    const { advanceClock } = ctx.harness;
    check(advanceClock, "A controllable clock is required");
    const store = fixture(ctx);
    const card = await store.card("unfiled-failure");
    await store.apply([card], [item(card.cardId)]);
    await advanceClock(hour);
    await store.apply([card], [item(card.cardId)]);
    await advanceClock(hour);
    await store.fail(card.cardId);
    equal(await store.pending(), [], "Failure starts its own cooldown");
    await advanceClock(hour);
    equal(await store.pending(), [card], "A failure does not exhaust or overwrite the unfiled budget");
    await store.apply([card], [item(card.cardId)]);
    await advanceClock(hour);
    equal(await store.pending(), [], "The successful retry uses the third unfiled outcome");

    const next = await store.card("unfiled-exhaustion");
    await store.apply([next], [item(next.cardId)]);
    await advanceClock(hour);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await store.fail(next.cardId);
      equal(await store.pending(), [], "Every failure starts a cooldown");
      await advanceClock(hour);
      equal(await store.pending(), attempt < 3 ? [next] : [], "Only the first two failures retry after the delay");
    }
  }),
  cardCase(32, "overlapping workers can apply only the last unfiled outcome", async ctx => {
    const { advanceClock } = ctx.harness;
    check(advanceClock, "A controllable clock is required");
    const store = fixture(ctx);
    const { scope, placement, write } = store;
    const card = await store.card("overlap");
    for (let attempt = 0; attempt < 2; attempt++) {
      await store.apply([card], [item(card.cardId)]);
      await advanceClock(hour);
    }
    const { indexRevision } = await store.catalog();
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => write(tx =>
      placement.applyCardPlacement(tx, scope, { indexRevision, cards: [card] }, { items: [item(card.cardId)] }))));
    equal(results.map(result => result.status === "fulfilled" ? "applied" : result.reason.code).sort(),
      ["applied", "revision_conflict", "revision_conflict", "revision_conflict"], "Only one worker can consume the remaining outcome");
  }),
  cardCase(33, "unfiled writes retry and explicit drops close the current hash", async ctx => {
    const { advanceClock } = ctx.harness;
    check(advanceClock, "A controllable clock is required");
    const store = fixture(ctx);
    const dropped = await store.card("dropped");
    const unfiled = await store.card("unfiled");
    const topic = await store.seedTopics();
    await store.apply([dropped], [{ cardId: dropped.cardId, parentIds: [topic.id] }]);
    equal(await store.drop(dropped.cardId), { dropped: 1 }, "Drop removes the membership");
    await store.apply([unfiled], [item(unfiled.cardId)]);
    await advanceClock(hour);
    equal(await store.pending(), [unfiled], "Only the unfiled marker retries");
    equal(await store.drop(unfiled.cardId), { dropped: 0 }, "Drop records intent even when no memberships remain");
    await advanceClock(hour);
    equal(await store.pending(), [], "Dropping an unfiled outcome closes it");
    const edited = await store.card(dropped.cardId, "Edited card");
    equal(await store.pending(), [edited], "New content is eligible");
  }),
  cardCase(34, "two card applies opening topics in one transaction share one index advance", async ctx => {
    const store = fixture(ctx);
    const { scope, placement, write } = store;
    const cards = [await store.sourcedCard("first"), await store.sourcedCard("second")];
    const { indexRevision } = await store.catalog();
    await write(async tx => {
      for (const card of cards) {
        const result = await placement.applyCardPlacement(tx, scope, { indexRevision, cards: [card] }, {
          items: [item(card.cardId, { title: card.cardId, parentL2Ids: [] })],
        });
        equal(result.createdTopics.length, 1, "Each apply creates a topic");
      }
    });
    equal((await store.catalog()).indexRevision, indexRevision + 1, "Both writes share one index revision");
  }),
  cardCase(35, "card parent errors follow proposal order across levels", async ctx => {
    const store = fixture(ctx);
    const first = await store.sourcedCard("first");
    const second = await store.sourcedCard("second");
    const existing = await store.seedTopics();
    const before = await store.catalog();
    await rejects(() => store.apply([first, second], [
      item(first.cardId, { title: "Invalid guide", parentL2Ids: [existing.id] }),
      { cardId: second.cardId, parentIds: ["absent-topic"] },
    ]), "invalid_ref");
    equal(await store.catalog(), before, "The mixed batch leaves the catalog unchanged");
  }),
  cardCase(38, "a source-less card fails its guard before an absent L2 is checked", async ctx => {
    const store = fixture(ctx);
    const card = await store.card("source-less");
    const before = await store.catalog();
    await rejects(() => store.apply([card], [
      item(card.cardId, { title: "Unproven guide", parentL2Ids: ["absent-topic"] }),
    ]), "revision_conflict");
    equal(await store.catalog(), before, "The rejected proposal does not open a topic");
    equal(await store.pending(), [card], "The card is still pending");
  }),
  .../** @type {const} */ (["hide", "revise"]).map((change, index) =>
    cardCase(36 + index, `a card-opened title retires when its memory source is subject to ${change}`, async ctx => {
      const store = fixture(ctx);
      const source = await store.memory("A source for title visibility");
      const card = await store.card("title-visibility", undefined, [source]);
      const { createdTopics: [child] } = await store.apply([card], [item(card.cardId, {
        title: "Card guide", parentL2Ids: [],
      })]);
      const before = await store.catalog();
      equal(before.items, [child], "The source is current and visible");
      if (change === "hide") {
        await ctx.harness.seedFact(store.scope.owner, {
          ...store.scope, kind: "identity", origin: "forget", actionId: "hide-title-source", memoryId: source.id,
        });
      } else await store.revise(source);
      const after = await store.catalog();
      equal(after.items, [{ ...child, title: null }], "The noncurrent title is masked");
      check(after.indexRevision > before.indexRevision, "The index advances when title visibility changes");
    })),
  cardCase(39, "member headers mask empty topics after card deletion or memory forget", async ctx => {
    const store = fixture(ctx);
    const { scope, read, write, placement } = store;
    const { documentCards, memories } = ctx.adapter;
    check(documentCards?.purgeById, "Card deletion is required");
    const purgeById = documentCards.purgeById.bind(documentCards);
    const source = await store.memory("Source survives card deletion");
    const card = await store.card("sole-member", undefined, [source]);
    const { createdTopics: [opened] } = await store.apply([card], [item(card.cardId, { title: "Guide", parentL2Ids: [] })]);
    const topic = { id: opened.id, level: opened.level, title: opened.title };
    equal(await store.hostedMembers(opened.id), { topic, items: [], nextCursor: null },
      "A card-only topic has a visible title in the memory-only projection");
    await write(tx => purgeById(tx, scope, card.cardId, "forget"));
    equal(await read(tx => documentCards.get(tx, scope, card.cardId)), null, "The opening card was deleted");
    equal((await read(tx => memories.get(tx, scope, source.id)))?.revision, source.revision, "The source remains current");
    equal(await read(tx => placement.forMemory(tx, scope, source.id)), [], "The source was never filed");
    equal((await store.catalog()).items.find(({ id }) => id === opened.id), { ...opened, title: null },
      "A surviving memory source cannot authorize the deleted card's title");
    for (const members of [store.hostedMembers, store.members]) {
      equal(await members(opened.id), { topic: { ...topic, title: null }, items: [], nextCursor: null },
        "The deleted card leaves an empty header with no title");
    }

    const memory = await store.memory("The sole memory member");
    const { indexRevision } = await store.catalog();
    const { createdTopics: [control] } = await write(tx => placement.applyPlacement(tx, scope, {
      indexRevision, memoryRevisions: [{ memoryId: memory.id, revision: memory.revision }],
    }, { items: [{ memoryId: memory.id, parentIds: [], newL1: { title: "Memory topic", parentL2Ids: [] } }] }));
    await store.forget(memory.id);
    for (const members of [store.hostedMembers, store.members]) {
      equal(await members(control.id), {
        topic: { id: control.id, level: control.level, title: null }, items: [], nextCursor: null,
      }, "The same rule covers a memory-opened topic after its last member is forgotten");
    }
  }),
  cardCase(40, "an apply based on a pending card cannot undo a same-hash drop", async ctx => {
    const { advanceClock } = ctx.harness;
    check(advanceClock, "A controllable clock is required");
    const store = fixture(ctx);
    const { scope, placement, write } = store;
    const card = await store.sourcedCard("dropped");
    const before = await store.catalog();
    const guard = { indexRevision: before.indexRevision, cards: await store.pending() };
    equal(guard.cards, [card], "The worker held the pending guard before the drop");
    equal(await store.drop(card.cardId), { dropped: 0 }, "Dropping a pending card records the drop without memberships");
    await rejects(() => write(tx => placement.applyCardPlacement(tx, scope, guard, {
      items: [item(card.cardId, { title: "Must stay closed", parentL2Ids: [] })],
    })), "revision_conflict");
    equal(await store.catalog(), before, "No topic opened or index revision advanced");
    equal(await store.topicsFor(card.cardId), [], "No membership was written");
    await rejects(() => store.apply([card], [item(card.cardId)]), "revision_conflict");
    await advanceClock(hour);
    equal(await store.pending(), [], "The drop marker still keeps the hash closed");
  }),
  cardCase(41, "an apply conflict leaves the losing worker's healthy batchmate due", async ctx => {
    const { advanceClock } = ctx.harness;
    const { documentCards } = ctx.adapter;
    check(advanceClock && documentCards, "A controllable clock and cards are required");
    const store = fixture(ctx);
    const a = await store.card("a");
    for (let attempt = 0; attempt < 2; attempt++) {
      await store.apply([a], [item(a.cardId)]);
      await advanceClock(hour);
    }
    const b = await store.card("b");
    const options = { ...ctx.adapter, scope: store.scope, placement: store.placement, documentCards };
    const place = ctx.harness.placePendingCardsBatch ?? placePendingCardsBatch;
    /** @param {Parameters<Parameters<typeof placePendingCardsBatch>[0]["classify"]>[0]} snapshot */
    async function unfiled({ cards }) {
      equal(cards.map(({ cardId, contentHash }) => ({ cardId, contentHash })), [b, a],
        "Both workers classify the same two cards");
      return { items: cards.map(({ cardId }) => item(cardId)) };
    }
    const loser = await place({ ...options, async classify(snapshot) {
      const proposal = await unfiled(snapshot);
      const winner = await place({ ...options, classify: unfiled });
      equal(winner, { status: "applied", placed: [{ cardId: b.cardId, topicIds: [] }, { cardId: a.cardId, topicIds: [] }],
        createdTopics: [] }, "The winner uses A's last slot and B's first");
      return proposal;
    } });
    check(loser.status === "failed" && loser.error.code === "revision_conflict", "The loser encounters A's cap at apply");
    equal(await store.pending(), [b], "B can re-open immediately after the winner's first unfiled result");
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await advanceClock(hour);
      equal(await store.pending(), [b], "B is due with its remaining budget and A stays capped");
      await store.apply([b], [item(b.cardId)]);
    }
    await advanceClock(hour);
    equal(await store.pending(), [], "B exhausts its budget after exactly two more outcomes");
  }),
  {
    ...cardCase(42, "regenerated cards with a corrected source receipt do not block the queue", async ctx => {
      const store = fixture(ctx);
      const { scope, placement } = store;
      const { documentCards, memories, raw, suppressions, uow } = ctx.adapter;
      check(documentCards, "Card placement requires a card store");
      const existing = await store.seedTopics();
      const original = "The gate uses brass fasteners.";
      const receipt = { client: "fixture", sessionId: "inspection", messageId: "fasteners",
        role: /** @type {const} */ ("user"), occurredAtMs: 1, excerpt: original };
      const input = await row(ctx, original);
      const source = await uow.run(scope.owner, { pauseLock: true }, async tx => {
        if (raw) {
          const { client, sessionId, messageId, role, occurredAtMs } = receipt;
          await raw.archive(tx, { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) },
            [{ id: messageId, role, occurredAtMs, content: original }]);
        }
        return memories.insert(tx, scope, input, [receipt], 1);
      });
      const ids = ["a", "b", "c", "d", "e"];
      for (const id of ids) await store.card(id, undefined, [{ id: source.id, revision: source.revision }]);
      /** @type {import("@cairn-ink/core").TextFact} */
      const fact = { ...scope, kind: "text", mode: "exact", origin: "edit", actionId: "fixture-edit",
        sourceMemory: { id: source.id, createdAtMs: source.createdAtMs },
        text: { digests: [await coreDigest(original)], keyId: null } };
      const incarnation = (await ctx.hash(factIncarnationBody(fact))).slice("sha256:".length);
      const replacement = await row(ctx, "The gate uses polymer rivets.");
      const { revision } = await uow.run(scope.owner, { pauseLock: true }, async tx => {
        await suppressions.writeFact(tx, fact, incarnation);
        return memories.replaceContent(tx, scope, source.id, source.revision, replacement, null, 2);
      });
      const regenerated = [];
      for (const id of ids) {
        regenerated.push(await store.card(id, "Regenerated document " + id, [{ id: source.id, revision }]));
      }
      const sixth = await store.sourcedCard("sixth");
      equal(await store.pending(), regenerated, "The five regenerated hashes are visible and ahead of the healthy card");

      /** @type {string[][]} */
      const batches = [];
      /** @type {Awaited<ReturnType<typeof placePendingCards>>[]} */
      const results = [];
      for (let run = 0; run < 2; run++) {
        results.push(await placePendingCards({
          ...ctx.adapter, scope, placement, documentCards, gate: { async assertOpen() {} },
          model: { model: "scripted", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }) {
            const request = /** @type {import("@cairn-ink/core").ClassificationInput} */ (input);
            const wireParent = request.map.find(({ moc }) => moc.title === existing.title)?.moc.id;
            check(wireParent, "Existing-topic filing is available to the classifier");
            const titles = request.memories.map(({ content }) => content.split("\n\n", 1)[0]);
            batches.push(titles);
            return { items: request.memories.map(({ id: memoryId }, i) => titles[i] === sixth.cardId
              ? { memoryId, parentIds: [] }
              : { memoryId, parentIds: [wireParent], newL1: { title: "Card inspection", parentL2Ids: [] } }) };
          } },
        }));
      }
      equal(batches, [ids, [sixth.cardId]], "The second run must reach the healthy card");
      equal(results.map(result => result.status === "failed" ? result.error.code : result.status),
        ["applied", "applied"], "No title-source refusal at apply");
      for (const id of ids) check((await store.topicsFor(id)).includes(existing.id), "Existing-topic filing stays available");
    }),
    requests: { rawArchive: true },
  },
];
