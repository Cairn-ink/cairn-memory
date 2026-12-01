import { compareUtf8, toCoreError } from "@cairn-ink/core";
import { check, equal, rejects, row } from "./support.mjs";

/** @import { Scope, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

/** @param {CaseContext} ctx @param {Scope} [scope] */
export function documentCardLinkFixture(ctx, scope = ctx.scope(null)) {
  const { uow, memories, documentCards } = ctx.adapter;
  check(documentCards, "Document card store is required");
  /** @template T @param {(tx: Tx) => Promise<T>} work */
  const write = work => uow.run(scope.owner, { pauseLock: true }, work);
  return {
    documentCards, scope, write,
    /** @param {string} text */
    async memory(text) {
      const input = await row(ctx, text);
      const { id, revision } = await write(tx => memories.insert(tx, scope, input, [], 1));
      return { id, revision };
    },
    /** @param {string} id @param {StoredDocumentCardRecord["sourceMemories"]} sourceMemories
     * @param {string} [body] */
    async card(id, sourceMemories, body = "Details from the original log.") {
      const record = { id, scope, title: "Field log", body, origin: /** @type {const} */ ("manual"),
        sourceMessage: null, date: null, contentHash: await ctx.hash(body), sourceMemories, sentences: [], stale: [] };
      equal(await write(tx => documentCards.put(tx, scope, record)), { status: "inserted" }, "Expected a new card");
      return record;
    },
    /** @param {readonly string[]} ids */
    async lookup(ids) {
      const lookup = documentCards.cardsForMemories;
      check(lookup, "Expected linked card lookup");
      const links = await uow.run(scope.owner, { readOnly: true }, tx => lookup.call(documentCards, tx, scope, ids));
      return links.sort((a, b) => compareUtf8(a.memoryId, b.memoryId) || compareUtf8(a.cardId, b.cardId));
    },
  };
}

/** @param {number} number @param {string} title @param {ConformanceCase["run"]} run @returns {ConformanceCase} */
function batchCase(number, title, run) {
  return {
    id: `T-CARD-FOR-MEMORIES-${number}`, title, needs: ["documentCards"],
    async run(ctx) {
      if (typeof ctx.adapter.documentCards?.cardsForMemories !== "function") return "cardsForMemories is optional";
      return run(ctx);
    },
  };
}

export const DOCUMENT_CARD_FOR_MEMORIES_CASES = [
  batchCase(1, "returns each direct link once and excludes hidden, tombstoned and correction-only links", async ctx => {
    const f = documentCardLinkFixture(ctx);
    const memory = { id: "m-primary", revision: 1 }, other = { id: "m-supporting", revision: 1 };
    const hidden = { id: "m-hidden", revision: 1 }, tombstoned = { id: "m-tombstoned", revision: 1 };
    await f.card("a-direct", [memory, other]);
    await f.card("b-direct", [memory]);
    await f.card("hidden", [memory, hidden]);
    await f.card("tombstoned", [memory, tombstoned]);
    await f.card("unlinked", []);
    await f.write(tx => f.documentCards.markStale(tx, f.scope, "a-direct", { memoryId: memory.id, replacementMemoryId: "replacement" }));
    await f.write(tx => f.documentCards.hideWhere(tx, f.scope, { sourceMemoryId: hidden.id }, "forget", { retainText: true }));
    await f.write(tx => f.documentCards.hideWhere(tx, f.scope, { sourceMemoryId: tombstoned.id }, "forget", { purge: true }));
    equal(await f.lookup([other.id, "replacement", memory.id, memory.id, "unknown"]), [
      { memoryId: memory.id, cardId: "a-direct" },
      { memoryId: memory.id, cardId: "b-direct" },
      { memoryId: other.id, cardId: "a-direct" },
    ], "Only direct live bindings in the batch appear");
  }),
  batchCase(2, "looks up links only in the requested scope and caps batches at 64 IDs", async ctx => {
    const f = documentCardLinkFixture(ctx);
    const otherOwner = documentCardLinkFixture(ctx, { owner: ctx.otherOwner, namespace: null });
    const memory = { id: "shared-memory-id", revision: 1 };
    await f.card("personal", [memory]);
    await otherOwner.card("other-owner", [memory]);
    const otherScope = documentCardLinkFixture(ctx, ctx.scope("project\0lookup"));
    try {
      await otherScope.card("other-scope", [memory]);
      equal(await otherScope.lookup([memory.id]), [{ memoryId: memory.id, cardId: "other-scope" }], "Only the project link appears");
    } catch (error) {
      if (toCoreError(error).code !== "capability_unavailable") throw error;
      await rejects(() => otherScope.lookup([memory.id]), "capability_unavailable");
    }
    equal(await f.lookup(Array(64).fill(memory.id)), [{ memoryId: memory.id, cardId: "personal" }], "Only the personal link appears");
    equal(await otherOwner.lookup([memory.id]), [{ memoryId: memory.id, cardId: "other-owner" }], "Only the other owner's link appears");
    equal(await f.lookup([]), [], "An empty batch returns no links");
    await rejects(() => f.lookup(Array(65).fill(memory.id)), "invalid_input");
  }),
];
