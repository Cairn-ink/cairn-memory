import { placePending, placePendingCards, regroupTopics } from "../../core/src/index.mjs";
import { bindTopicRegroupProposal } from "../../core/src/topics/regroup-plan.mjs";
import { buildDocumentCard } from "../../core/src/routing/index.mjs";
import { check, equal, rejects } from "./support.mjs";
import { topicRegroupFixture } from "./topics-regroup-cases.mjs";

/** @import { CaptureMessage, DocumentCardSourceMessage, StoredDocumentCardRecord, InspectStore, RawCapture, RawStore, Scope, SuppressionStore, TopicRegroupProposal, Tx } from "../../core/src/ports/index.d.ts" */
/** @typedef {Omit<Parameters<typeof topicRegroupFixture>[0], "regroup" | "memories" | "documentCards"> & {
 *   memories: import("../../core/src/ports/index.d.ts").MemoryStore;
 *   documentCards: NonNullable<import("../../core/src/ports/index.d.ts").StorageAdapter<StoredDocumentCardRecord>["documentCards"]>;
 *   raw: Pick<RawCapture, "importArchive" | "recordForgottenImportSources"> & Pick<RawStore, "fenceSession">;
 *   suppressions: Pick<SuppressionStore, "writeFact">;
 *   hashSession: (scope: Scope, client: string, sessionId: string) => string;
 *   inspect?: InspectStore;
 *   hardDelete?: (cardId: string) => Promise<unknown>;
 * }} Adapter */

const page = { cursor: null, limit: 100 };
const hosted = /** @type {const} */ ({ ...page, projection: "hosted" });
const gate = { async assertOpen() {} };

/** @param {string} value */
async function digest(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** @param {Adapter} adapter */
export function topicTitleProvenanceFixture(adapter) {
  const { uow, scope, memories, placement, documentCards, raw, suppressions } = adapter;
  const fixture = topicRegroupFixture({ ...adapter, regroup: regroupTopics });
  let requestNumber = 0;
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);

  /** @param {string} id @param {{memoryId: string; revision: number}} link
   * @param {DocumentCardSourceMessage | null} [sourceMessage] */
  async function card(id, link, sourceMessage = null) {
    const body = "Field notes for " + id;
    if (sourceMessage) {
      const { client, sessionId, messageId } = sourceMessage;
      const { card: built } = await buildDocumentCard({ id: messageId, role: "user", content: body },
        { scope, client, canonicalSessionKey: adapter.hashSession(scope, client, sessionId) });
      check(built, "Build the canonical ID for the Raw-backed card");
      id = built.id;
    }
    const contentHash = await digest(body);
    const record = { id, scope, title: id, body, contentHash, date: null,
      ...(sourceMessage ? { origin: /** @type {const} */ ("router"), sourceMessage } :
        { origin: /** @type {const} */ ("import"), sourceMessage: null }),
      sourceMemories: [{ id: link.memoryId, revision: link.revision }], sentences: [], stale: [] };
    const result = await write(tx => documentCards.put(tx, scope, record));
    equal(result.status, "inserted", "The fixture has a current card");
    return { cardId: id, contentHash, record };
  }

  /** @param {import("../../core/src/ports/index.d.ts").TopicCardPlacementGuard[]} cards
   * @param {import("../../core/src/ports/index.d.ts").CardPlacementProposal["items"]} items */
  async function placeCards(cards, items) {
    const { indexRevision } = await fixture.catalog();
    return write(tx => placement.applyCardPlacement(tx, scope, { indexRevision, cards }, { items }));
  }

  /** @param {boolean} [alias] */
  async function source(alias = false) {
    const session = { client: alias ? "mcp" : "fixture-client", sessionId: alias ? "mcp-save:source" : "card-session" };
    /** @type {CaptureMessage} */
    const message = { id: "source-message", role: "user", content: "A standalone Raw note.", occurredAtMs: 10 };
    const archive = raw.importArchive;
    check(archive, "Raw import is required");
    equal((await write(tx => archive(tx, scope, session, [message]))).archived, 1, "Archive the card's independent Raw source");
    return { session, message, address: { ...session, messageId: message.id } };
  }

  /** @param {Awaited<ReturnType<typeof source>>} evidence @param {string} kind */
  async function hideSource({ session, message }, kind) {
    const common = { ...scope, actionId: "fixture-forget", origin: /** @type {const} */ ("forget") };
    if (kind === "span") {
      const contentDigest = await digest(message.content);
      await write(tx => suppressions.writeFact(tx, {
        ...common, kind: "rawSpan", sessionKeyHash: adapter.hashSession(scope, session.client, session.sessionId),
        messageKey: message.id, startUtf16: 0, endUtf16: message.content.length, contentDigest,
      }, contentDigest));
    } else if (kind === "alias") {
      const deny = raw.recordForgottenImportSources;
      check(deny, "Raw address tombstones are required");
      const alias = { ...session, client: "fixture-client" };
      equal((await write(tx => deny(tx, scope, alias, [message], { forgotten: [0] }))).denied, 1,
        "Tombstone the aliased Raw address");
    } else {
      await write(tx => raw.fenceSession(tx, scope, session));
    }
  }

  /** @param {string} mode */
  async function group(mode) {
    const related = await fixture.save("Durable memory evidence shared with the cards");
    const rawEvidence = ["span", "alias", "withdrawal"].includes(mode) ? await source(mode === "alias") : undefined;
    const opener = await card("opening-card", related, rawEvidence?.address && mode !== "withdrawal" ? rawEvidence.address : null);
    const contributor = mode === "stale-offer" || mode === "coalesced" || mode === "withdrawal"
      ? await card("other-contributor", related, rawEvidence?.address) : opener;
    const created = { title: "Document index", parentL2Ids: [], newL2Title: "Document island" };
    const guard = (/** @type {typeof opener} */ entry) => ({ cardId: entry.cardId, contentHash: entry.contentHash });
    const guards = [guard(opener)];
    /** @type {import("../../core/src/ports/index.d.ts").CardPlacementProposal["items"]} */
    const items = [{ cardId: opener.cardId, parentIds: [], newL1: created }];
    if (contributor !== opener) {
      guards.push(guard(contributor));
      if (mode === "stale-offer") Object.assign(guards[1], { offerState: 1 });
      items.push({ cardId: contributor.cardId, parentIds: [],
        ...(mode === "coalesced" && { newL1: { ...created, title: "document index" } }) });
    }
    const { createdTopics } = await placeCards(guards, items);
    const [island, topic] = createdTopics;
    check(island?.level === "L2" && topic?.level === "L1" && createdTopics.length === 2, "The batch opens one L1 and one L2");
    const member = await fixture.save("Independent memory member");
    await fixture.file(member, { parentIds: [topic.id] });
    const observer = await card("independent-card", related);
    await placeCards([guard(observer)], [{ cardId: observer.cardId, parentIds: [topic.id] }]);
    return { related, opener, contributor, member, observer, topic, island, rawEvidence };
  }

  /** @param {Awaited<ReturnType<typeof group>>} g @param {boolean} visible */
  async function readers({ related, observer, member, topic, island }, visible) {
    const l1 = visible ? topic.title : null;
    const l2 = visible ? island.title : null;
    const names = [l1, l2];
    /** @type {Error[]} */
    const errors = [];
    /** @param {string} surface @param {() => Promise<void>} fn */
    async function verify(surface, fn) {
      try { await fn(); }
      catch (cause) { errors.push(new Error(surface + ": " + (cause instanceof Error ? cause.message : String(cause)), { cause })); }
    }
    for (const [label, options] of /** @type {const} */ ([["default", page], ["hosted", hosted]])) {
      await verify(label + " list", async () => {
        const { items } = await read(tx => placement.list(tx, scope, /** @type {typeof page} */ (options)));
        equal([topic, island].map(t => items.find(({ id }) => id === t.id)?.title), names, "List titles and surviving rows");
      });
      await verify(label + " members", async () => {
        for (const [id, title] of [[topic.id, l1], [island.id, l2]]) {
          const result = await read(tx => placement.members(tx, scope, /** @type {string} */ (id),
            /** @type {typeof page} */ (options)));
          equal(result.topic?.title, title, "Member header title");
          check(result.items.some(item => item.id === member.memoryId), "Independent memory remains filed");
        }
      });
    }
    await verify("catalog", async () => {
      const { items } = await fixture.catalog();
      equal([topic, island].map(t => items.find(({ id }) => id === t.id)?.title), names, "Catalog titles");
    });
    await verify("regroup snapshot", async () => {
      const { topics, islands } = await fixture.snapshot();
      equal([topics.find(t => t.id === topic.id)?.title, islands.find(t => t.id === island.id)?.title], names, "Regroup titles");
    });
    await verify("memory annotations", async () => {
      const annotated = await read(tx => placement.forMemories?.(tx, scope, [member.memoryId]) ?? Promise.resolve([]));
      equal(annotated, [{ memoryId: member.memoryId, topics: [{ id: topic.id, title: l1 }] }], "Memory annotations retain the topic ID");
    });
    if (placement.forCards) await verify("card annotations", async () => {
      const annotated = await read(tx => placement.forCards?.(tx, scope, [observer.cardId]) ?? Promise.resolve([]));
      equal(annotated, [{ cardId: observer.cardId, topics: [{ id: topic.id, title: l1 }] }], "Card annotations retain the topic ID");
    });
    const inspect = adapter.inspect;
    if (inspect) await verify("compatibility inspect", async () => {
      const { item } = await read(tx => inspect.item(tx, scope, member.memoryId, { limit: 5, includeQualification: false }));
      equal(item?.placements.map(p => [p.id, ("title" in p ? p.title : undefined)]), [[topic.id, l1]], "Inspect retains the topic ID");
    });
    for (const [kind, classify] of /** @type {const} */ ([["memory", placePending], ["card", placePendingCards]])) {
      await verify(kind + " classifier", async () => {
        const pending = ++requestNumber;
        if (kind === "memory") await fixture.save("Pending memory for the classifier " + pending);
        else await card("pending-" + pending, related);
        let request;
        const result = await classify({ ...adapter, gate,
          fence: { async assertVisible(_tx, _scope, refs) { return [...refs]; } },
          model: { model: "fixture", contextWindow: 8192, countTokens: () => 1,
            async call(_stage, { input }) {
              request = /** @type {import("../../core/src/index.mjs").ClassificationInput} */ (input);
              return { items: request.memories.map(({ id }) => ({ memoryId: id, parentIds: [] })) };
            },
          },
        });
        check(result.status === "applied" && request, "The scripted classifier ran: " + JSON.stringify(result));
        equal(/** @type {import("../../core/src/index.mjs").ClassificationInput} */ (request).map.map(({ moc }) => moc.title),
          names, "Only verified titles enter the request");
      });
    }
    if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join(", "));
  }

  /** @param {Awaited<ReturnType<typeof group>>} g */
  async function liveMemory({ related }) {
    const memory = await read(tx => memories.get(tx, scope, related.memoryId));
    equal(memory?.revision, related.revision, "The contributing card's linked memory is still current");
  }

  return { ...fixture, card, group, readers, liveMemory, hideSource, read, write };
}

/** @param {Adapter} adapter @param {string} kind */
export async function verifyCardTitleReaders(adapter, kind) {
  const fixture = topicTitleProvenanceFixture(adapter);
  const group = await fixture.group(kind);
  await fixture.readers(group, true);
  const unrelated = await fixture.save("Unrelated memory to forget");
  await fixture.erase(unrelated.memoryId);
  await fixture.readers(group, true);
  if (group.rawEvidence) await fixture.hideSource(group.rawEvidence, kind);
  else if (kind === "changed-hash") {
    const body = "Replaced card body";
    const contentHash = await digest(body);
    equal((await fixture.write(tx => adapter.documentCards.put(tx, adapter.scope,
      { ...group.contributor.record, body, contentHash }))).status, "replaced", "Replace the classified card version");
  } else if (kind === "hard-delete") {
    check(adapter.hardDelete, "Hard deletion is available");
    await adapter.hardDelete(group.contributor.cardId);
    await fixture.readers(group, false);
    await fixture.write(tx => adapter.documentCards.put(tx, adapter.scope, group.contributor.record));
  } else {
    await fixture.write(tx => adapter.documentCards.purgeById?.(tx, adapter.scope, group.contributor.cardId, "forget") ??
      Promise.resolve());
  }
  await fixture.liveMemory(group);
  await fixture.readers(group, false);
}

/** @param {Adapter} adapter @param {"join" | "full" | "rename" | "alias"} kind */
export async function verifyRegroupCardEvidence(adapter, kind) {
  const fixture = topicTitleProvenanceFixture(adapter);
  const group = await fixture.group("tombstone");
  const left = await fixture.topic("Independent left");
  const right = await fixture.topic("Independent right", kind === "rename" ? { newIsland: "Replaceable island" } : {});
  let snapshot = await fixture.snapshot();
  const name = "Independent island";
  let id;
  if (kind === "alias") {
    // Only the previously named L2 and the unrelated L1s enter this request.
    await fixture.apply(snapshot, {
      mode: "join", coveredTopicIds: [left.id, right.id], shownIslandIds: [group.island.id], assignments: [],
      newIsland: { title: name, topicIds: [left.id, right.id], nameFrom: [left.id] },
    });
  } else if (kind === "join") {
    // An unparented card-made title is shown but does not name or join this island.
    const solo = await fixture.save("Memory linked to another opening card");
    const card = await fixture.card("another-card", solo);
    const initial = await fixture.catalog();
    const applied = await fixture.write(tx => adapter.placement.applyCardPlacement(tx, adapter.scope, {
      indexRevision: initial.indexRevision, cards: [{ cardId: card.cardId, contentHash: card.contentHash }],
    }, { items: [{ cardId: card.cardId, parentIds: [], newL1: { title: "Other card title", parentL2Ids: [] } }] }));
    const child = applied.createdTopics[0];
    snapshot = await fixture.snapshot();
    await fixture.apply(snapshot, {
      mode: "join", coveredTopicIds: [left.id, right.id, child.id], shownIslandIds: [], assignments: [],
      newIsland: { title: name, topicIds: [left.id, right.id], nameFrom: [left.id] },
    });
    const created = (await fixture.snapshot()).islands.find(island => island.title === name);
    check(created, "The join wrote a visible title");
    id = created.id;
    await fixture.write(tx => adapter.documentCards.purgeById?.(tx, adapter.scope, card.cardId, "forget") ?? Promise.resolve());
  } else {
    const old = right.islandId ?? null;
    /** @type {TopicRegroupProposal} */
    const proposal = {
      mode: "full", coveredTopicIds: [left.id, right.id, group.topic.id],
      shownIslandIds: [group.island.id, ...(old ? [old] : [])],
      islands: [
        { keepId: group.island.id, title: group.island.title ?? "Document island", topicIds: [group.topic.id], nameFrom: [group.topic.id] },
        { keepId: old, title: name, topicIds: old ? [left.id] : [left.id, right.id], nameFrom: [left.id] },
      ],
    };
    const result = await fixture.apply(snapshot, proposal);
    if (old) equal(result.islandsRenamed, 1, "The unrelated island was renamed in place");
    id = old;
  }
  const named = (await fixture.snapshot()).islands.find(island => island.title === name);
  // The join case withdraws its contributor after confirming the initially written name below.
  const target = named ?? (await fixture.snapshot()).islands.find(island => island.topicIds.includes(left.id));
  check(target && (!id || target.id === id), "The unrelated island has surviving members and the expected ID");
  if (kind !== "join") {
    equal(target.title, name, "The new name is visible before the card is forgotten");
    await fixture.write(tx => adapter.documentCards.purgeById?.(tx, adapter.scope, group.contributor.cardId, "forget") ?? Promise.resolve());
  }
  await fixture.liveMemory(group);
  equal((await fixture.snapshot()).islands.find(island => island.id === target.id)?.title, null,
    "An island retains card provenance from shown titles even when none of its members supplied it");
}

/** @param {Adapter} adapter @param {(purge: () => Promise<unknown>) => void} [purgeAfterRead] */
export async function verifyStaleRegroupAlias(adapter, purgeAfterRead) {
  const { placement, documentCards, scope } = adapter;
  const fixture = topicTitleProvenanceFixture(adapter);
  const group = await fixture.group("tombstone");
  const left = await fixture.topic("Unrelated left");
  const right = await fixture.topic("Unrelated right");
  const snapshot = await fixture.snapshot();
  const alias = snapshot.islands.find(({ id }) => id === group.island.id);
  check(alias?.title, "The card-made alias is visible when the proposal is staged");
  /** @type {TopicRegroupProposal} */
  const output = {
    mode: "full", coveredTopicIds: [left.id, right.id], shownIslandIds: [alias.id],
    islands: [{ keepId: null, title: alias.title, topicIds: [left.id, right.id], nameFrom: [left.id] }],
  };
  const proposal = bindTopicRegroupProposal(snapshot, output);
  check(placement.applyRegroup && documentCards.purgeById, "The adapter can regroup and purge cards");
  const applyRegroup = placement.applyRegroup.bind(placement);
  const purgeById = documentCards.purgeById.bind(documentCards);
  await rejects(() => fixture.write(async tx => {
    // The start revision is still the proposal's revision after an in-transaction purge.
    const purge = () => purgeById(tx, scope, group.contributor.cardId, "forget");
    if (purgeAfterRead) purgeAfterRead(purge);
    else await purge();
    return applyRegroup(tx, scope, snapshot.indexRevision, proposal);
  }), "topic_index_moved");
  equal(await fixture.snapshot(), snapshot, "A stale regroup rolls back without writing any topics");
  await fixture.write(tx => purgeById(tx, scope, group.contributor.cardId, "forget"));
  await fixture.liveMemory(group);
  const after = await fixture.snapshot();
  equal(after.islands.find(({ id }) => id === alias.id)?.title, null, "Only the card evidence was withdrawn");
  equal(after.topics.filter(({ id }) => id === left.id || id === right.id).map(({ parentIds }) => parentIds),
    [[], []], "Neither unrelated topic joined a stale island");
}
