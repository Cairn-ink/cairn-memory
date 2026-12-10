import { bindTopicRegroupProposal } from "../../core/src/topics/regroup-plan.mjs";
import { check, equal, rejects } from "./support.mjs";

/** @import { RegroupOptions, regroupTopics } from "@cairn-ink/core" */
/** @import { DocumentCardStore, ModelPort, SourceLessDocumentCardRecord, StoredDocumentCardRecord, TopicRegroupProposal, TopicRegroupSnapshot, TopicStore } from "@cairn-ink/core/ports" */
/** @import { PlacementItem } from "@cairn-ink/core" */

/** @typedef {Pick<RegroupOptions, "uow" | "scope"> & {
 *   memories: Pick<import("@cairn-ink/core/ports").MemoryStore, "get" | "insert" | "erase">;
 *   placement: TopicStore;
 *   documentCards: Pick<DocumentCardStore<StoredDocumentCardRecord>, "put">;
 *   regroup: typeof regroupTopics;
 *   embeddingDimensions?: number;
 *   tokenizer?: () => { encode(text: string, allowed: string[], disallowed: string[]): { length: number }; free(): void };
 * }} Fixture */
/** @typedef {{id: string; title: string; members: number}} ModelTopic */
/** @typedef {{id: string; title: string | null; topicIds?: string[]; protected?: boolean}} ModelIsland */
/** @typedef {{topics: ModelTopic[]; islands: ModelIsland[]; nameLanguage: string; newIslands: number}} ModelInput */
/** @typedef {(input: ModelInput) => unknown} Respond */

const page = { cursor: null, limit: 200 };
const zero = { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };

/** @param {string} text */
async function hash(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return "sha256:" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

/** @param {unknown} result @param {object} schema */
function regroupWireOutput(result, schema) {
  if (!result || typeof result !== "object") return result;
  const fields = /** @type {{properties?: {assignments?: object; islands?: object}}} */ (schema).properties;
  if (fields?.assignments && "assignments" in result && Array.isArray(result.assignments)) {
    const group = /** @type {{newIsland?: {title: string; topicIds: string[]; nameFrom: string[]}}} */ (result).newIsland;
    return { assignments: result.assignments.map(({ topicId, islandIds }) => ({ t: topicId, p: islandIds })),
      ...(group && { newIsland: { n: group.title, t: group.topicIds, h: group.nameFrom } }) };
  }
  if (fields?.islands && "islands" in result && Array.isArray(result.islands)) {
    return { islands: result.islands.map(({ keepId, title, topicIds, nameFrom }) => ({ i: keepId, n: title, t: topicIds, h: nameFrom })) };
  }
  return result;
}

/** @param {Fixture} fixture */
export function topicRegroupFixture({ uow, scope, memories, placement, documentCards, regroup, embeddingDimensions, tokenizer }) {
  const { owner } = scope;
  const { regroupSnapshot, applyRegroup } = placement;
  if (!regroupSnapshot || !applyRegroup) throw new Error("The adapter must implement topic regrouping");
  const embedding = embeddingDimensions
    ? { model: "test", vector: [1, ...Array(embeddingDimensions - 1).fill(0)] }
    : null;
  let calls = 0;

  const snapshot = () => uow.run(owner, { readOnly: true }, tx => regroupSnapshot.call(placement, tx, scope));

  /** @param {string} text */
  async function save(text) {
    const textHash = await hash(text);
    const { id, revision } = await uow.run(owner, { pauseLock: true }, tx => memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null }, embedding,
    }, [], 1));
    return { memoryId: id, revision };
  }

  /** @param {Awaited<ReturnType<typeof save>>} guard @param {Omit<PlacementItem, "memoryId">} placementItem */
  async function file({ memoryId, revision }, placementItem) {
    return uow.run(owner, {}, async tx => {
      const { indexRevision } = await placement.catalog(tx, scope, page);
      return placement.applyPlacement(tx, scope, { memoryRevisions: [{ memoryId, revision }], indexRevision },
        { items: [{ memoryId, ...placementItem }] });
    });
  }

  return {
    save, file, snapshot, tokenizer,
    /** @param {string} title @param {{text?: string; parentIds?: string[]; newIsland?: string}} [options] */
    async topic(title, { text = "Evidence for " + title, parentIds = [], newIsland } = {}) {
      const guard = await save(text);
      const { createdTopics } = await file(guard, {
        parentIds: [], newL1: { title, parentL2Ids: parentIds, ...(newIsland && { newL2Title: newIsland }) },
      });
      const topic = createdTopics.find(({ level }) => level === "L1");
      if (!topic) throw new Error("Expected a new L1");
      return { ...topic, ...guard, islandId: createdTopics.find(({ level }) => level === "L2")?.id };
    },
    async cardTopic() {
      const { memoryId, revision } = await save("カタカナの記録");
      const cardId = "fixture-card";
      const body = "Document body stays local";
      const contentHash = await hash(body);
      /** @type {SourceLessDocumentCardRecord} */
      const card = { id: cardId, scope, body, contentHash, origin: "import", title: "Card title stays local",
        date: null, sourceMessage: null, sourceMemories: [{ id: memoryId, revision }], sentences: [], stale: [] };
      await uow.run(owner, {}, tx => documentCards.put(tx, scope, card));
      await uow.run(owner, {}, async tx => {
        const { indexRevision } = await placement.catalog(tx, scope, page);
        return placement.applyCardPlacement(tx, scope, { indexRevision, cards: [{ cardId, contentHash }] }, {
          items: [{ cardId, parentIds: [], newL1: { title: "Card topic", parentL2Ids: [] } }],
        });
      });
    },
    /** @param {string} id */
    async erase(id) {
      await uow.run(owner, { pauseLock: true }, tx => memories.erase(tx, scope, id));
    },
    catalog: () => uow.run(owner, { readOnly: true }, tx => placement.catalog(tx, scope, page)),
    islands: () => uow.run(owner, { readOnly: true }, tx =>
      placement.list(tx, scope, { ...page, level: "L2", projection: "hosted" })),
    /** @param {string} id */
    members: id => uow.run(owner, { readOnly: true }, tx =>
      placement.members(tx, scope, id, { ...page, projection: "hosted" })),
    /** @param {TopicRegroupSnapshot} observed @param {TopicRegroupProposal} proposal */
    apply: (observed, proposal) => uow.run(owner, {}, tx =>
      applyRegroup.call(placement, tx, scope, observed.indexRevision, bindTopicRegroupProposal(observed, proposal))),
    calls: () => calls,
    /** @param {Respond} respond @param {readonly string[]} [newTopicIds] @param {number} [maxTopics]
     * @param {(text: string) => number} [countTokens] @param {RegroupOptions["onDiagnostic"]} [onDiagnostic] */
    run: (respond, newTopicIds, maxTopics, countTokens = text => Math.ceil(text.length / 3), onDiagnostic) => {
      /** @type {ModelPort} */
      const model = {
        model: "test", contextWindow: 8192, countTokens,
        ...(maxTopics !== undefined && {
          fits: (_stage, { input }) => /** @type {ModelInput} */ (input).topics.length <= maxTopics,
        }),
        async call(stage, { input, schema }) {
          equal(stage, "regroup", "Use the dedicated model stage");
          check(schema, "The request must include a strict schema");
          calls++;
          return regroupWireOutput(await respond(/** @type {ModelInput} */ (input)), schema);
        },
      };
      const options = { uow, scope, placement, memories, gate: { async assertOpen() {} }, model, newTopicIds, onDiagnostic };
      return regroup(options);
    },
  };
}

/** @param {ModelInput} input @param {string} title @param {string | null} [keepId] */
function oneIsland({ topics }, title, keepId = null) {
  return { islands: [{ keepId, title, topicIds: topics.map(({ id }) => id), nameFrom: [topics[0].id] }] };
}

/** @typedef {ReturnType<typeof topicRegroupFixture>} Store */
/** @param {string} title @param {(store: Store) => Promise<void>} run */
const regroupCase = (title, run) => ({ title, run });

export const TOPIC_REGROUP_CASES = [
  regroupCase("full covers the visible map and an unchanged full preserves IDs, names and index", async store => {
    await store.topic("Tools", { text: "工具與維修" });
    await store.topic("Notes", { text: "旅行筆記" });
    const before = await store.snapshot();
    equal(before.islands.length, 0, "Start with no islands");
    equal(await store.run(input => {
      equal(input.nameLanguage, "Traditional Chinese (zh-TW, 繁體中文)", "Use source language");
      equal(Object.keys(input).sort(), ["islands", "nameLanguage", "newIslands", "topics"], "Only send regroup data");
      equal(input.topics.map(topic => Object.keys(topic).sort()), [["id", "members", "title"], ["id", "members", "title"]],
        "Do not disclose source IDs, revisions or text");
      equal(input.topics.map(({ members }) => members), [1, 1], "Use current member counts");
      return oneIsland(input, "日常");
    }), { status: "applied", mode: "full", ...zero, topicsChanged: 2, islandsCreated: 1 }, "Create one island");
    const grouped = await store.snapshot();
    equal(grouped.indexRevision, before.indexRevision + 1, "Advance the index once");
    const [island] = grouped.islands;
    check(grouped.topics.every(({ parentIds }) => parentIds.length === 1 && parentIds[0] === island.id), "Cover every topic");
    equal(await store.apply(grouped, {
      mode: "full", islands: [{ keepId: null, title: "Renaming attempt", topicIds: island.topicIds, nameFrom: island.topicIds }],
    }), zero, "Keep stable IDs and names even if the model proposes replacing them");
    equal(await store.snapshot(), grouped, "Identical membership must leave the map and revision unchanged");
    equal(await store.run(() => { throw new Error("Idle must never call the model"); }), { status: "idle", mode: "idle" }, "Second tick is idle");
    equal(store.calls(), 1, "One model call");
  }),

  regroupCase("empty visible L1s enter a full regroup without triggering it", async store => {
    const empty = await store.topic("Empty topic");
    await store.file(empty, { parentIds: [] });
    await store.topic("First occupied topic");
    equal(await store.run(() => null), { status: "idle", mode: "idle" }, "Empty L1s cannot trigger full");
    await store.topic("Second occupied topic");
    equal((await store.run(input => {
      equal(input.topics.length, 3, "Full covers the whole visible map");
      equal(input.topics.find(({ title }) => title === "Empty topic")?.members, 0, "Use the actual member count");
      return oneIsland(input, "Whole map");
    })).status, "applied", "A second occupied L1 triggers full");
  }),

  regroupCase("visible card members contribute their count without sending card text", async store => {
    await store.topic("Memory topic");
    await store.cardTopic();
    equal((await store.run(input => {
      equal(input.topics.find(({ title }) => title === "Card topic")?.members, 1, "Count the visible card member");
      equal(input.nameLanguage, "Japanese", "Use title-source memory scripts");
      check(!JSON.stringify(input).includes("stays local"), "Do not send card titles or bodies");
      return oneIsland(input, "資料");
    })).status, "applied", "The card-only topic contributes to the full trigger");
  }),

  regroupCase("join files the new topics once and preserves existing edges and names", async store => {
    const old = await store.topic("Trees", { newIsland: "Nature" });
    const second = await store.topic("Streams", { newIsland: "Water" });
    const fresh = await store.topic("Leaves");
    const before = await store.snapshot();
    equal(await store.run(({ topics, islands }) => {
      equal(topics.map(({ title }) => title), ["Leaves"], "Only unparented visible L1s are join candidates");
      check(islands.every(island => !Object.hasOwn(island, "topicIds")), "Join does not send existing membership");
      return { assignments: [{ topicId: topics[0].id, islandIds: islands.map(({ id }) => id) }] };
    }, [fresh.id]), { status: "applied", mode: "join", ...zero, topicsChanged: 1 }, "Join without changing islands");
    const after = await store.snapshot();
    for (const prior of [old, second]) {
      equal(after.topics.find(({ id }) => id === prior.id), before.topics.find(({ id }) => id === prior.id),
        "Preserve the prior assignment");
    }
    equal(after.topics.find(({ id }) => id === fresh.id)?.parentIds.length, 2, "Store every chosen parent");
    equal(after.islands.map(({ id, title }) => ({ id, title })), before.islands.map(({ id, title }) => ({ id, title })),
      "Names and IDs are unchanged");
    equal((await store.run(() => null)).status, "idle", "A joined topic never re-enters the queue");
    equal(store.calls(), 1, "Only one dispatch");
  }),

  regroupCase("more than eight islands triggers full and deletes the islands without children", async store => {
    for (let i = 0; i < 9; i++) await store.topic("Topic " + i, { newIsland: "Island " + i });
    const before = await store.snapshot();
    equal(before.islands.length, 9, "Start above the island limit");
    const result = await store.run(input => {
      equal(input.islands.length, 9, "Provide every existing island");
      check(input.islands.every(island => island.topicIds?.length === 1), "Send existing memberships in full mode");
      return oneIsland(input, "Consolidated", input.islands[0].id);
    });
    equal(result, { status: "applied", mode: "full", ...zero, topicsChanged: 8, islandsRenamed: 1, islandsDeleted: 8 },
      "Keep the chosen ID and prune the rest");
    equal((await store.snapshot()).islands.map(({ title }) => title), ["Consolidated"], "Keep only a nonempty island");
  }),

  regroupCase("more than eight eligible unparented topics can join existing islands", async store => {
    await store.topic("Trees", { newIsland: "Nature" });
    const ids = await seedTopics(store, Array.from({ length: 9 }, (_, i) => "Unfiled topic " + i));
    equal((await store.run(input => {
      equal(input.topics.length, 9, "Only send unparented L1s");
      return { assignments: input.topics.map(({ id }) => ({ topicId: id, islandIds: [input.islands[0].id] })) };
    }, ids)).mode, "join", "Join above the old batch limit");
    check((await store.snapshot()).topics.every(({ parentIds }) => parentIds.length), "Cover all ten topics");
  }),

  regroupCase("masked L1s never count or leave their parents", async store => {
    const protectedTopic = await store.topic("Withheld title", { newIsland: "Original island" });
    const keeper = await store.save("Another current memory in the withheld topic");
    await store.file(keeper, { parentIds: [protectedTopic.id] });
    await store.erase(protectedTopic.memoryId);
    const masked = await store.snapshot();
    equal(masked.topics.map(({ title, members }) => ({ title, members })), [{ title: null, members: 1 }], "Mask the L1 title");
    equal(await store.run(() => null), { status: "idle", mode: "idle" }, "A masked topic cannot cause repeated regrouping");
    for (let i = 0; i < 9; i++) await store.topic("Visible " + i);
    equal((await store.run(input => {
      check(!JSON.stringify(input).includes("Withheld title"), "Never disclose a masked L1 or use it to name an island");
      equal(input.topics.length, 9, "Count only the visible L1s");
      equal(input.islands[0].topicIds, [], "Withhold masked L1 identifiers in existing island memberships");
      return oneIsland(input, "Repaired island", input.islands[0].id);
    })).status, "applied", "Visible topics can repair the masked island name");
    const after = await store.snapshot();
    equal(after.topics.find(({ id }) => id === protectedTopic.id)?.parentIds, [protectedTopic.islandId],
      "Keep the masked L1's original parent");
    equal(store.calls(), 1, "Only dispatch for visible topics");
  }),

  regroupCase("a moved index aborts regroup without writes", async store => {
    await store.topic("One");
    await store.topic("Two");
    const before = await store.snapshot();
    equal(await store.run(async input => {
      await store.save("Concurrent write");
      return oneIsland(input, "Combined");
    }), { status: "failed", mode: "full", error: { code: "topic_index_moved", retryable: true } }, "Check revision in apply");
    const after = await store.snapshot();
    equal({ ...after, indexRevision: before.indexRevision }, before, "No regroup write survived");
    equal(after.indexRevision, before.indexRevision + 1, "Only the concurrent write advanced the revision");
  }),

  regroupCase("forgetting any selected name source masks L2 in hosted list, members and catalog", async store => {
    await store.topic("Keep serving");
    const source = await store.topic("Primary evidence");
    await store.topic("Secondary evidence");
    const unrelated = await store.topic("Unrelated evidence");
    await store.run(({ topics }) => ({ islands: [{
      keepId: null, title: "Selected island", topicIds: topics.map(({ id }) => id),
      nameFrom: topics.filter(({ title }) => title.endsWith("evidence") && !title.startsWith("Unrelated")).map(({ id }) => id),
    }] }));
    const [{ id }] = (await store.snapshot()).islands;
    equal((await store.islands()).items[0]?.title, "Selected island", "Initially visible in the hosted list");
    equal((await store.members(id)).topic.title, "Selected island", "Initially visible on the hosted member page");
    await store.erase(unrelated.memoryId);
    equal((await store.members(id)).topic.title, null, "Include members outside nameFrom");
    await store.erase(source.memoryId);
    equal((await store.islands()).items[0]?.title, null, "Hosted list masks L2 names");
    const members = await store.members(id);
    equal(members.topic.title, null, "Hosted members masks L2 names");
    equal(members.items.length, 2, "Withholding a title preserves visible members");
    equal((await store.catalog()).items.find(topic => topic.id === id)?.title, null, "Catalog masks L2 names");
    const renamed = await store.run(input => {
      equal(input.islands[0].title, null, "Withhold the old island name from the model too");
      return oneIsland(input, "Fresh name", input.islands[0].id);
    });
    equal(renamed, { status: "applied", mode: "full", ...zero, islandsRenamed: 1 }, "Refresh the masked title and sources");
    equal((await store.members(id)).topic.title, "Fresh name", "Keep the existing island ID");
    equal((await store.run(() => null)).status, "idle", "Repair converges");
  }),

  regroupCase("a fourth parent is discarded while the rest of the proposal applies", async store => {
    await store.topic("One");
    await store.topic("Two");
    equal(await store.run(({ topics }) => ({ islands: Array.from({ length: 4 }, (_, index) => ({
      keepId: null, title: "Island " + index, topicIds: topics.map(({ id }) => id), nameFrom: [topics[0].id],
    })) })), { status: "applied", mode: "full", ...zero, islandsCreated: 3, topicsChanged: 2 }, "Enforce the parent cap");
    check((await store.snapshot()).topics.every(({ parentIds }) => parentIds.length === 3), "Keep three parents");
  }),
];

TOPIC_REGROUP_CASES.push(
  regroupCase("name provenance covers an island member omitted from the hint", async store => {
    const a = await store.topic("Garden notes");
    await store.topic("House notes");
    const result = await store.run(({ topics }) => {
      const hint = topics.find(({ title }) => title === "House notes");
      if (!hint) throw new Error("Missing naming hint topic");
      return { islands: [{ keepId: null, title: "Garden notes", topicIds: topics.map(({ id }) => id), nameFrom: [hint.id] }] };
    });
    equal(result.status, "applied", "The hint is a valid subset");
    const [{ id }] = (await store.snapshot()).islands;
    equal((await store.members(id)).topic.title, "Garden notes", "The named island starts visible");
    await store.erase(a.memoryId);
    equal((await store.islands()).items[0]?.title, null, "The hosted header masks the uncited source");
    equal((await store.members(id)).topic.title, null, "The member header masks the uncited source");
    equal((await store.catalog()).items.find(topic => topic.id === id)?.title, null, "The catalog masks the uncited source");
    equal((await store.run(input => oneIsland(input, "House notes", input.islands[0].id))).status, "applied",
      "Repair the masked name from visible members");
    equal((await store.members(id)).topic.title, "House notes", "The repaired name is visible");
  }),
);

/** @param {Store} store @param {number} count */
async function seedIslands(store, count) {
  for (let i = 0; i < count; i++) await store.topic("Anchor " + i, { newIsland: "Region " + i });
  return store.snapshot();
}

/** @param {Store} store @param {string[]} titles */
async function seedTopics(store, titles) {
  const ids = [];
  for (const title of titles) ids.push((await store.topic(title)).id);
  return ids;
}

/** @param {Store} store */
async function idleTicks(store) {
  const calls = store.calls();
  for (let tick = 0; tick < 3; tick++) {
    equal(await store.run(() => null), { status: "idle", mode: "idle" }, "Idle without newly placed IDs");
    equal(store.calls(), calls, "An idle tick makes zero model calls");
  }
}

TOPIC_REGROUP_CASES.push(
  regroupCase("a partial join leaves two of five in other and never offers them again", async store => {
    const { islands, topics: anchors } = await seedIslands(store, 2);
    const ids = await seedTopics(store, ["Leaf A", "Leaf B", "Leaf C", "Unrelated A", "Unrelated B"]);
    const stale = await store.topic("Previously declined");
    const masked = await store.topic("Masked");
    await store.erase(masked.memoryId);
    equal(await store.run(input => {
      equal(input.topics.map(({ title }) => title).sort(),
        ["Leaf A", "Leaf B", "Leaf C", "Unrelated A", "Unrelated B"], "Offer only supplied visible unparented L1s");
      return { assignments: input.topics.filter(({ title }) => title.startsWith("Leaf"))
        .map(({ id }) => ({ topicId: id, islandIds: [input.islands[0].id] })) };
    }, [...ids, anchors[0].id, islands[0].id, masked.id, "unknown", ids[0]]),
    { status: "applied", mode: "join", ...zero, topicsChanged: 3 }, "Decline two of five offers");
    const after = await store.snapshot();
    for (const prior of anchors) equal(after.topics.find(({ id }) => id === prior.id), prior, "Keep all existing edges");
    for (const id of [...ids.slice(3), stale.id]) {
      equal(after.topics.find(topic => topic.id === id)?.parentIds, [], "The topic stays in other");
    }
    equal(after.islands.map(({ id, title }) => ({ id, title })),
      islands.map(({ id, title }) => ({ id, title })), "Keep island IDs and names");
    await idleTicks(store);
    equal(await store.run(() => null, ids.slice(3)), { status: "idle", mode: "idle" },
      "Resubmitting declined IDs does not offer them again");
    const [later] = await seedTopics(store, ["Later leaf"]);
    equal(await store.run(input => {
      equal(input.topics.map(({ title }) => title), ["Later leaf"], "Never reoffer a declined topic");
      return { assignments: [{ topicId: input.topics[0].id, islandIds: [] }] };
    }, [later]), { status: "applied", mode: "join", ...zero }, "An explicit decline is a no-op");
    equal(store.calls(), 2, "One call per set of new IDs");
  }),

  regroupCase("a join at five islands may create one island and binds its name to all members", async store => {
    const { islands } = await seedIslands(store, 5);
    const titles = ["版畫", "素描", "水彩"];
    const ids = await seedTopics(store, titles);
    const before = await store.snapshot();
    equal(await store.run(input => {
      equal(input.nameLanguage, "Traditional Chinese (zh-TW, 繁體中文)", "Use the owner's source language");
      equal(input.newIslands, 1, "Offer one new island slot");
      const topicIds = input.topics.map(({ id }) => id);
      return { assignments: [], newIsland: { title: "美術", topicIds, nameFrom: topicIds.slice(0, 1) } };
    }, ids), { status: "applied", mode: "join", ...zero, islandsCreated: 1, topicsChanged: 3 }, "Create one new island");
    const after = await store.snapshot();
    equal(after.islands.filter(({ id }) => islands.some(row => row.id === id)), islands, "Existing islands stay unchanged");
    const created = after.islands.find(({ title }) => title === "美術");
    equal(created?.topicIds, [...ids].sort(), "Only offered topics are in the new island");
    const omitted = before.topics.filter(({ id }) => ids.includes(id))[1].titleSources[0];
    await store.erase(omitted.memoryId);
    equal((await store.snapshot()).islands.find(({ id }) => id === created?.id)?.title, null,
      "Erasing a source outside the naming hint masks the new island");
  }),

  regroupCase("join apply rejects a rename, member removal, merge, or multiple new islands", async store => {
    const { islands, topics } = await seedIslands(store, 5);
    const ids = await seedTopics(store, ["Brushes", "Pencils", "Paint"]);
    const before = await store.snapshot();
    const group = { title: "Art", topicIds: ids, nameFrom: ids.slice(0, 1) };
    const join = { mode: /** @type {const} */ ("join"), coveredTopicIds: ids, assignments: [] };
    for (const mutation of [
      { islands: [{ ...group, keepId: islands[0].id }] },
      { coveredTopicIds: [topics[0].id], assignments: [{ topicId: topics[0].id, islandIds: [] }] },
      { coveredTopicIds: [topics[0].id], assignments: [{ topicId: topics[0].id, islandIds: [islands[1].id] }] },
      { newIsland: [group, { ...group, title: "Studio" }] },
      { newIsland: { ...group, keepId: islands[0].id } },
      { newIsland: group, assignments: [{ topicId: ids[0], islandIds: [islands[0].id] }] },
    ]) {
      const proposal = /** @type {TopicRegroupProposal} */ (/** @type {unknown} */ ({ ...join, ...mutation }));
      await rejects(() => store.apply(before, proposal), "invalid_input");
      equal(await store.snapshot(), before, "A rejected join does not write");
    }
    equal(await store.apply(before, join), zero, "An unchanged join may decline every topic");
  }),

  regroupCase("join cannot create a ninth island", async store => {
    const { islands } = await seedIslands(store, 8);
    const [id] = await seedTopics(store, ["Brushes"]);
    const before = await store.snapshot();
    equal(await store.run(input => {
      equal(input.newIslands, 0, "Expose no free slot");
      const topicIds = input.topics.map(({ id }) => id);
      return { assignments: [], newIsland: { title: "Art", topicIds, nameFrom: topicIds } };
    }, [id]), { status: "failed", mode: "join", error: { code: "invalid_model_output", retryable: false } },
    "Reject the ninth island from the model");
    const proposal = {
      mode: /** @type {const} */ ("join"), assignments: [], newIsland: { title: "Art", topicIds: [id], nameFrom: [id] },
    };
    await rejects(() => store.apply(before, proposal), "invalid_input");
    equal((await store.snapshot()).islands, islands, "All eight islands remain");
    equal(await store.snapshot(), before, "Neither rejection changes the index");
  }),

  regroupCase("a budgeted join has one new island slot across its batches", async store => {
    await seedIslands(store, 5);
    const ids = await seedTopics(store, ["Drafting", "Carving", "Casting", "Painting"]);
    /** @type {number[]} */
    const slots = [];
    equal(await store.run(input => {
      slots.push(input.newIslands);
      const topicIds = input.topics.map(({ id }) => id);
      return { assignments: [], ...(input.newIslands && {
        newIsland: { title: "Craft", topicIds, nameFrom: topicIds.slice(0, 1) },
      }) };
    }, ids, 2), { status: "applied", mode: "join", ...zero, islandsCreated: 1, topicsChanged: 2 },
    "Drain the join while creating at most one island");
    equal(slots, [1, 0], "The second batch cannot create another island");
    equal((await store.snapshot()).topics.filter(({ parentIds }) => !parentIds.length).length, 2, "Leave two in other");
  }),

  regroupCase("budgeted full offers every remaining topic once in the same run and then idles", async store => {
    const titles = Array.from({ length: 10 }, (_, i) => "Topic " + i);
    await seedTopics(store, titles);
    /** @type {string[][]} */
    const batches = [];
    equal(await store.run(input => {
      batches.push(input.topics.map(({ title }) => title));
      return batches.length === 1 ? oneIsland(input, "First subjects") : { assignments: [] };
    }, undefined, 3), { status: "applied", mode: "full", ...zero, islandsCreated: 1, topicsChanged: 3 },
    "Apply the full and drain the remaining offers");
    equal(batches.map(batch => batch.length), [3, 3, 3, 1], "Every call fits the budget");
    equal(batches.flat().sort(), titles, "Each topic is offered exactly once");
    equal((await store.snapshot()).topics.filter(({ parentIds }) => !parentIds.length).length, 7, "Keep seven in other");
    await idleTicks(store);
    equal(store.calls(), 4, "No calls across three later ticks");
  }),

  ...[6, 8].map(count => regroupCase("domain drift from " + count + " islands does not force-fit", async store => {
    const { islands } = await seedIslands(store, count);
    const ids = await seedTopics(store, [
      ...Array.from({ length: 9 }, (_, i) => "Pottery practice " + i),
      ...Array.from({ length: 3 }, (_, i) => "Pottery client logistics " + i),
    ]);
    const result = await store.run(input => {
      const assignments = input.topics.flatMap(topic => {
        const matches = input.islands.filter(island => island.title?.split(" ")[0] === topic.title.split(" ")[0]);
        return matches.length ? [{ topicId: topic.id, islandIds: matches.map(({ id }) => id) }] : [];
      });
      const topicIds = input.topics.filter(({ title }) => title.startsWith("Pottery practice")).map(({ id }) => id);
      return { assignments, ...(input.newIslands && {
        newIsland: { title: "Pottery practice", topicIds, nameFrom: topicIds.slice(0, 1) },
      }) };
    }, ids);
    const canCreate = count === 6;
    equal(result, { status: "applied", mode: "join", ...zero, islandsCreated: Number(canCreate), topicsChanged: canCreate ? 9 : 0 },
      "Apply only the cohesive new group when a slot is available");
    const after = await store.snapshot();
    const existing = new Set(islands.map(({ id }) => id));
    const burst = after.topics.filter(({ id }) => ids.includes(id));
    equal({
      other: burst.filter(({ parentIds }) => parentIds.length === 0).length,
      newIsland: burst.filter(({ parentIds }) => parentIds.some(id => !existing.has(id))).length,
      forceFitted: burst.filter(({ parentIds }) => parentIds.some(id => existing.has(id))).length,
    }, { other: canCreate ? 3 : 12, newIsland: canCreate ? 9 : 0, forceFitted: 0 }, "Drift outcomes");
    equal(after.islands.filter(({ id }) => existing.has(id)), islands, "Existing islands stay unchanged");
  })),
);

TOPIC_REGROUP_CASES.push(
  ...["join", "full"].map(mode => regroupCase(mode + " masks a name copied from an offered nonmember", async store => {
    if (mode === "join") await seedIslands(store, 1);
    const copied = await store.topic("Copied subject");
    const other = await store.topic("Different subject");
    const result = await store.run(input => {
      const member = input.topics.find(({ title }) => title === other.title);
      check(member, "Offer the distinct member");
      const group = { title: copied.title, topicIds: [member.id], nameFrom: [member.id] };
      if (mode === "join") return { assignments: [], newIsland: group };
      const source = input.topics.find(({ title }) => title === copied.title);
      check(source, "Offer the copied subject");
      return { islands: [{ keepId: null, ...group },
        { keepId: null, title: "Separate group", topicIds: [source.id], nameFrom: [source.id] }] };
    }, [copied.id, other.id]);
    equal(result.status, "applied", "Apply the model's proposed name");
    const island = (await store.snapshot()).islands.find(({ title }) => title === copied.title);
    check(island, "The copied title starts visible");
    equal(island.topicIds, [other.id], "The copied subject is outside the island");
    await store.erase(copied.memoryId);
    equal((await store.members(island.id)).topic.title, null, "Forgetting the nonmember masks the name");
    equal((await store.islands()).items.find(({ id }) => id === island.id)?.title, null, "Hosted list masks the name");
    equal((await store.catalog()).items.find(({ id }) => id === island.id)?.title, null, "Catalog masks the name");
    equal((await store.run(input => {
      check(input.islands.every(({ title }) => title !== copied.title), "Do not send the withheld island title");
      const member = input.topics.find(({ title }) => title === other.title);
      const keep = input.islands.find(row => member && row.topicIds?.includes(member.id));
      check(keep, "Provide the island's visible member");
      return oneIsland(input, "Repaired subject", keep.id);
    })).status, "applied", "A full run repairs the name");
    equal((await store.members(island.id)).topic.title, "Repaired subject", "The fresh name is visible");
    await idleTicks(store);
  })),

  regroupCase("join masks a new name copied from an existing island", async store => {
    const old = await store.topic("Existing subject", { newIsland: "Existing region" });
    const fresh = await store.topic("Fresh subject");
    equal((await store.run(({ topics, islands }) => ({ assignments: [],
      newIsland: { title: islands[0].title + " notes", topicIds: [topics[0].id], nameFrom: [topics[0].id] },
    }), [fresh.id])).status, "applied", "Apply a name copied from an island title");
    const created = (await store.snapshot()).islands.find(({ title }) => title === "Existing region notes");
    check(created, "The new name starts visible");
    await store.erase(old.memoryId);
    equal((await store.members(created.id)).topic.title, null, "Withhold names copied from an island outside the group");
  }),

  regroupCase("one-topic full batches repair legacy overflow and settle", async store => {
    const { islands } = await seedIslands(store, 9);
    for (const { id, title } of islands) {
      const child = await store.topic("Withheld " + title, { parentIds: [id] });
      await store.erase(child.memoryId);
    }
    const before = await store.snapshot();
    const favored = before.topics.find(({ title, parentIds }) => title && parentIds.includes(islands[0].id));
    check(favored, "Find an in-cap anchor");
    await store.file(await store.save("Extra evidence for the in-cap anchor"), { parentIds: [favored.id] });

    /** @type {string[]} */
    const offered = [];
    equal((await store.run(input => {
      equal(input.topics.length, 1, "Allow only one visible topic per request");
      check(!JSON.stringify(input).includes("Withheld Region"), "Keep withheld titles and edges out of prompts");
      const [topic] = input.topics;
      offered.push(topic.title);
      const target = input.islands.slice(0, 8).find(island => island.topicIds?.includes(topic.id)) ?? input.islands[0];
      return oneIsland(input, target.title ?? "Recovered region", target.id);
    }, undefined, 1)).status, "applied", "Apply overflow repair in the first run");
    const after = await store.snapshot();
    const overflowId = islands.at(-1)?.id;
    check(after.topics.every(({ title, parentIds }) => title === null || !parentIds.includes(overflowId ?? "")),
      "Clear every visible edge to the overflow island");
    for (const hidden of before.topics.filter(({ title }) => title === null)) {
      equal(after.topics.find(({ id }) => id === hidden.id)?.parentIds, hidden.parentIds, "Preserve withheld edges");
    }
    equal(new Set(offered).size, offered.length, "Never resend an unchanged offer");
    check(offered.length <= before.topics.length, "Bound the number of requests by map size");
    await idleTicks(store);
  }),

  ...[1, 2].map(budget => regroupCase("budgeted full removes visible-only overflow with budget " + budget, async store => {
    const { islands: [overflow, ...protectedIslands] } = await seedIslands(store, 9);
    for (let index = 0; index < budget; index++) {
      await store.topic("Overflow anchor " + index, { parentIds: [overflow.id] });
    }
    for (const { id, title } of protectedIslands) {
      const child = await store.topic("Withheld " + title, { parentIds: [id] });
      await store.erase(child.memoryId);
    }
    const before = await store.snapshot();
    const overflowTopics = before.topics.filter(({ parentIds }) => parentIds.includes(overflow.id));
    const overflowTitles = new Set(overflowTopics.map(({ title }) => title));
    const offered = new Set();
    /** @type {number[]} */
    const overflowOffers = [];
    const result = await store.run(async input => {
      check(input.topics.length <= budget, "Each request fits the topic budget");
      check(!JSON.stringify(input).includes("Withheld Region"), "Keep withheld titles out of prompts");
      const prior = await store.snapshot();
      for (const topic of overflowTopics.filter(({ title }) => !offered.has(title))) {
        equal(prior.topics.find(({ id }) => id === topic.id)?.parentIds, topic.parentIds,
          "Preserve an unsent visible edge even if its island cannot accept assignments");
      }
      const protectedTargets = input.islands.filter(island => island.protected).slice(0, 8);
      const topicCount = input.topics.filter(({ title }) => overflowTitles.has(title)).length;
      if (topicCount) overflowOffers.push(topicCount);
      for (const { title } of input.topics) offered.add(title);
      // Follow the keep-ID rule when an eligible island already holds the supplied group.
      const target = protectedTargets.find(island => input.topics.every(topic => island.topicIds?.includes(topic.id)))
        ?? protectedTargets[0];
      check(target, "Offer a protected destination");
      return oneIsland(input, target.title ?? "Recovered region", target.id);
    }, undefined, budget);
    check(result.status === "applied" && result.mode === "full", "Complete the full in one run");
    equal(overflowOffers, [budget, 1], "Split the overflow anchors across two batches");
    const after = await store.snapshot();
    check(after.islands.length <= 8 && after.islands.every(({ title }) => title !== null), "Clear the full trigger");
    for (const hidden of before.topics.filter(({ title }) => title === null)) {
      equal(after.topics.find(({ id }) => id === hidden.id)?.parentIds, hidden.parentIds, "Preserve withheld edges");
    }
    check(store.calls() > 0 && store.calls() <= before.topics.length + before.islands.length + 1,
      "Bound the number of requests by map size");
    await idleTicks(store);
  })),

  regroupCase("full regroup leaves a consistently omitted bootstrap topic in Other", async store => {
    const ids = await seedTopics(store, ["Baking", "Gardening", "Unrelated"]);
    /** @type {import("@cairn-ink/core/ports").DiagnosticEvent[]} */
    const diagnostics = [];
    /** @type {Respond} */
    const model = ({ topics }) => ({ islands: topics.filter(({ title }) => title !== "Unrelated")
      .map(({ id, title }) => ({ keepId: null, title: title + " notes", topicIds: [id], nameFrom: [id] })) });
    equal(await store.run(model, undefined, undefined, undefined, event => { diagnostics.push(event); }),
      { status: "applied", mode: "full", ...zero, topicsChanged: 2, islandsCreated: 2 }, "Apply both groups");
    const after = await store.snapshot();
    equal(after.islands.map(({ title }) => title).sort(), ["Baking notes", "Gardening notes"], "Create both islands");
    equal(after.topics.filter(({ parentIds }) => !parentIds.length).map(({ title }) => title), ["Unrelated"],
      "Leave the omitted topic in Other");
    equal(diagnostics.filter(({ layer }) => layer === "core_apply"),
      [{ version: 1, stage: "regroup", layer: "core_apply", reason: "full_topics_omitted:1" }], "Report only the count");
    for (let tick = 0; tick < 3; tick++) {
      equal(await store.run(model, ids), { status: "idle", mode: "idle" },
        "The full trigger has cleared and the omitted topic waits for the next full");
    }
    equal(store.calls(), 1, "Three further ticks make no model calls");
  }),

  regroupCase("budgeted full drains after omitting a topic without offering it again", async store => {
    const { islands } = await seedIslands(store, 8);
    for (const { id, title } of islands) {
      const hidden = await store.topic("Withheld " + title, { parentIds: [id] });
      await store.erase(hidden.memoryId);
    }
    const omitted = await store.topic("Unrelated", { newIsland: "Overflow" });
    check(omitted.islandId, "Create the overflow island");
    const remaining = await store.topic("Remaining anchor", { parentIds: [omitted.islandId] });
    await store.file(await store.save("Extra evidence"), { parentIds: [omitted.id] });
    /** @type {string[]} */
    const offered = [];
    const result = await store.run(async input => {
      const [topic] = input.topics;
      equal(input.topics.length, 1, "Use one-topic batches");
      offered.push(topic.title);
      if (topic.title === omitted.title) return { islands: [] };
      if (topic.title === remaining.title) {
        equal((await store.snapshot()).topics.find(({ id }) => id === remaining.id)?.parentIds,
          [omitted.islandId], "Preserve the unsent edge until its batch");
        const target = input.islands.find(({ protected: retained }) => retained);
        check(target, "The second batch is full and offers a protected island");
        return oneIsland(input, target.title ?? "Region", target.id);
      }
      return { assignments: [] };
    }, undefined, 1);
    equal(result, { status: "applied", mode: "full", ...zero, topicsChanged: 2, islandsDeleted: 1 },
      "Drain both overflow batches");
    equal(offered, [omitted.title, remaining.title], "Offer the declined topic exactly once in the run");
    equal((await store.snapshot()).topics.find(({ id }) => id === omitted.id)?.parentIds, [], "Leave the omission in Other");
    await idleTicks(store);
  }),

  regroupCase("full regroup names bind the title sources of an omitted topic", async store => {
    const omitted = await store.topic("Omitted subject");
    await seedTopics(store, ["First member", "Second member"]);
    equal((await store.run(({ topics }) => ({
      islands: topics.filter(({ title }) => title !== omitted.title)
        .map(({ id, title }) => ({ keepId: null, title: title + " notes", topicIds: [id], nameFrom: [id] })),
    }))).status, "applied", "Apply names while omitting a topic");
    const after = await store.snapshot();
    equal(after.islands.length, 2, "Write both names");
    for (const { titleSources } of after.islands) {
      check(titleSources.some(({ memoryId, revision }) => memoryId === omitted.memoryId && revision === omitted.revision),
        "Each name binds the omitted topic's title source");
    }
    await store.erase(omitted.memoryId);
    equal((await store.islands()).items.map(({ title }) => title), [null, null], "Forgetting the omitted topic masks both names");
  }),

  regroupCase("repair full detaches an omitted visible topic and preserves withheld edges", async store => {
    const hidden = await store.topic("Withheld subject", { newIsland: "Withheld region" });
    check(hidden.islandId, "Create an island with a name source that can be withheld");
    const member = await store.topic("Remaining subject", { parentIds: [hidden.islandId] });
    const omitted = await store.topic("Unrelated", { parentIds: [hidden.islandId] });
    await store.erase(hidden.memoryId);
    const before = await store.snapshot();
    equal(before.islands[0]?.title, null, "Trigger repair with a masked name");
    equal((await store.run(input => {
      equal(input.topics.map(({ title }) => title).sort(), [member.title, omitted.title], "Send only the visible topics");
      equal(input.islands[0]?.title, null, "Withhold the island title");
      return oneIsland({ ...input, topics: input.topics.filter(({ title }) => title === member.title) },
        "Repaired region", input.islands[0].id);
    })).status, "applied", "Apply the repair without the omitted topic");
    const after = await store.snapshot();
    equal(after.topics.find(({ id }) => id === omitted.id)?.parentIds, [], "Remove the omitted topic's prior edge");
    for (const kept of [hidden, member]) {
      equal(after.topics.find(({ id }) => id === kept.id)?.parentIds, [hidden.islandId], "Preserve the other edges");
    }
    equal(after.islands.map(({ title }) => title), ["Repaired region"], "Restore the visible name");
    await idleTicks(store);
  }),

  regroupCase("long legacy island metadata fits bounded full batches", async store => {
    check(store.tokenizer, "Supply the bundled tokenizer");
    const encoding = store.tokenizer();
    try {
      const countTokens = (/** @type {string} */ text) => encoding.encode(text, [], []).length;
      for (let index = 0; index < 120; index++) {
        const longTitle = Array.from({ length: 77 }, (_, point) =>
          String.fromCodePoint(0x20000 + (index * 83 + point * 53) % 19000)).join("");
        await store.topic("Legacy anchor " + index, { newIsland: index + " " + longTitle });
      }
      const before = await store.snapshot();
      equal(before.islands.length, 120, "Start with an oversized legacy map");
      check(countTokens(JSON.stringify(before.islands.map(({ title }) => title))) > 6000,
        "Island titles alone exceed the bundled token budget");
      const result = await store.run(input => {
        const target = input.islands.find(({ protected: withheld }) => withheld) ?? input.islands[0];
        return oneIsland(input, "Condensed subjects", target.id);
      }, undefined, undefined, countTokens);
      equal(result.status, "applied", "Apply without a context budget error");
      check((await store.snapshot()).islands.length <= 8, "Restore the island cap");
      check(store.calls() > 0 && store.calls() <= before.topics.length, "Bounded model requests");
      await idleTicks(store);
    } finally {
      encoding.free();
    }
  }),
);
