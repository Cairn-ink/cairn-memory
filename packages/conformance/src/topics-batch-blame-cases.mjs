import { CoreError, placePendingBatch, placePendingCardsBatch } from "@cairn-ink/core";
import { check, equal, source } from "./support.mjs";

/** @import { ErrorCode, PlacePendingCardsBatchOptions } from "@cairn-ink/core" */
/** @import { DocumentCardStore, MemoryStore, Scope, StoredDocumentCardRecord, TopicCardPlacementGuard, TopicMemoryGuard, Tx } from "@cairn-ink/core/ports" */
/** @typedef {"card" | "memory"} Kind */
/** @typedef {Pick<PlacePendingCardsBatchOptions, "uow" | "placement"> & {
 *   scope: Scope;
 *   memories: Pick<MemoryStore, "get" | "readRevision" | "insert">;
 *   documentCards: Pick<DocumentCardStore<StoredDocumentCardRecord>, "get" | "put" | "visibilityInputs">;
 *   attempts: (kind: Kind, id: string) => Promise<number>;
 * }} Adapter */
/** @typedef {(adapter: Adapter) => Promise<void>} Case */

export const topicBatchBlameScope = { owner: "owner", namespace: null };

/** @param {string} text */
async function digest(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** @param {ErrorCode} code */
function failure(code) {
  return { status: "failed", phase: "snapshot", error: { code, retryable: new CoreError(code).retryable } };
}

/** @param {Adapter} adapter @param {Kind} kind @param {number} count */
async function fixture(adapter, kind, count) {
  const { uow, scope, placement, documentCards, memories } = adapter;
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
  const query = { limit: 5, includeOfferState: true };
  const pending = () => read(async tx => kind === "card" ? placement.pendingCards(tx, scope, query) : placement.pending(tx, scope, query));
  const indexRevision = async () => (await read(tx => placement.catalog(tx, scope, { cursor: null, limit: 1 }))).indexRevision;
  for (let i = 0; i < count; i++) {
    const text = "Placement evidence " + i;
    const hash = await digest(text);
    if (kind === "card") {
      const card = { id: "card-" + i, scope, origin: /** @type {const} */ ("import"), title: text,
        body: text, contentHash: hash, date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
      equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted", "Fixture card was inserted");
    } else {
      await write(tx => memories.insert(tx, scope, {
        kind: "fact", origin: "explicit", text, textHash: "sha256:" + hash, confidence: 1, source,
        embedding: { model: "fixture", vector: [1, ...Array(1535).fill(0)] },
      }, [], i + 1));
    }
  }
  const picked = await pending();
  equal(picked.length, count, "Fixture has the requested number of pending items");
  const ids = picked.map(guard => "cardId" in guard ? guard.cardId : guard.memoryId);
  const attempts = () => Promise.all(ids.map(id => adapter.attempts(kind, id)));
  const originalAttempts = await attempts();
  const originalIndex = await indexRevision();
  const unchanged = async () => {
    equal(await attempts(), originalAttempts, "No failure attempts were recorded");
    equal(await pending(), picked, "The original items remain pending in pick order");
    equal(await indexRevision(), originalIndex, "Index revision did not advance");
  };

  /** @type {Array<{ ids: readonly string[], code: ErrorCode, guards?: readonly (TopicCardPlacementGuard | TopicMemoryGuard)[],
   *   options?: { guardsOnly?: boolean } }>} */
  const receipts = [];
  let itemReads = 0;
  let catalogReads = 0;
  /** @param {{ readCode?: ErrorCode, readId?: string, receiptCode?: ErrorCode,
   *   fault?: "pending" | "catalog" | "model" | "apply" }} [faults] */
  function run({ readCode, readId = ids[0], receiptCode, fault } = {}) {
    /** @param {string} id */
    function beforeRead(id) {
      itemReads++;
      if (readCode && id === readId) throw new CoreError(readCode);
    }
    const topics = {
      ...placement,
      /** @type {typeof placement.pendingCards} */
      async pendingCards(...args) {
        if (fault === "pending") throw new CoreError("internal_error");
        return placement.pendingCards(...args);
      },
      /** @type {typeof placement.pending} */
      async pending(...args) {
        if (fault === "pending") throw new CoreError("internal_error");
        return placement.pending(...args);
      },
      /** @type {typeof placement.catalog} */
      async catalog(...args) {
        catalogReads++;
        if (fault === "catalog") throw new CoreError("internal_error");
        return placement.catalog(...args);
      },
      /** @type {typeof placement.markCardsFailed} */
      async markCardsFailed(tx, scope, ids, code, guards, options) {
        receipts.push({ ids, code, guards, options });
        if (receiptCode) throw new CoreError(receiptCode);
        return placement.markCardsFailed(tx, scope, ids, code, guards, options);
      },
      /** @type {typeof placement.markFailed} */
      async markFailed(tx, scope, ids, code, guards, options) {
        receipts.push({ ids, code, guards, options });
        if (receiptCode) throw new CoreError(receiptCode);
        return placement.markFailed(tx, scope, ids, code, guards, options);
      },
      /** @type {typeof placement.applyCardPlacement} */
      async applyCardPlacement(...args) {
        if (fault === "apply") throw new CoreError("invalid_input");
        return placement.applyCardPlacement(...args);
      },
      /** @type {typeof placement.applyPlacement} */
      async applyPlacement(...args) {
        if (fault === "apply") throw new CoreError("invalid_input");
        return placement.applyPlacement(...args);
      },
    };
    function classify() {
      if (fault === "model") throw new CoreError("classification_failed");
      check(fault === "apply", "Only the apply fault should reach classification");
    }
    return kind === "card" ? placePendingCardsBatch({
      uow, scope, placement: topics,
      fence: { async assertVisible(_tx, _selection, refs) { return [...refs]; } },
      documentCards: {
        ...documentCards,
        async get(tx, scope, id) {
          beforeRead(id);
          return documentCards.get(tx, scope, id);
        },
      },
      async classify({ cards }) {
        classify();
        return { items: cards.map(({ cardId }) => ({ cardId, parentIds: [] })) };
      },
    }) : placePendingBatch({
      uow, scope, placement: topics,
      memories: {
        ...memories,
        async get(tx, scope, id) {
          beforeRead(id);
          return memories.get(tx, scope, id);
        },
      },
      async classify({ memories }) {
        classify();
        return { items: memories.map(({ id: memoryId }) => ({ memoryId, parentIds: [] })) };
      },
    });
  }

  return { picked, ids, run, pending, attempts, originalAttempts, indexRevision, originalIndex, unchanged, receipts,
    reads: () => ({ items: itemReads, catalog: catalogReads }) };
}

/** @type {Array<[name: string, verify: Case]>} */
export const topicBatchBlameCases = [];

for (const kind of /** @type {const} */ (["card", "memory"])) {
  topicBatchBlameCases.push(
    [kind + " single snapshot fault writes one terminal receipt", async adapter => {
      const f = await fixture(adapter, kind, 1);
      const faults = { readCode: /** @type {const} */ ("internal_error") };
      equal(await f.run(faults), { ...failure("internal_error"), receipt: true }, "Snapshot failure confirms its receipt");
      equal(f.receipts, [{ ids: f.ids, code: "internal_error", guards: f.picked, options: { guardsOnly: true } }],
        "One guarded receipt uses the original pick");
      equal(f.reads(), { items: 1, catalog: 1 }, "Receipt skips snapshot reads");
      equal(await f.attempts(), [f.originalAttempts[0] + 1], "Exactly one failed attempt was persisted");
      equal(await f.run(faults), { status: "idle" }, "The terminal receipt prevents the next pick");
      equal(await f.indexRevision(), f.originalIndex, "Failure receipt did not advance the index");
    }],
    [kind + " five-item fault returns every guard in pick order", async adapter => {
      const f = await fixture(adapter, kind, 5);
      const result = { ...failure("internal_error"), blame: "batch", [kind === "card" ? "cards" : "memories"]: f.picked };
      const faults = { readId: f.ids[2], readCode: /** @type {const} */ ("internal_error") };
      equal(await f.run(faults), result, "Batch blame includes every picked guard");
      await f.unchanged();
      equal(await f.run(faults), result, "The next call picks the same batch");
      equal(f.receipts, [], "Neither call tried to write a receipt");
      await f.unchanged();
    }],
    [kind + " pending fault has no item blame", async adapter => {
      const f = await fixture(adapter, kind, 3);
      equal(await f.run({ fault: "pending" }), { ...failure("internal_error"), blame: "none" }, "Selection failure has no item blame");
      equal(f.reads(), { items: 0, catalog: 0 }, "Selection failed before snapshot reads");
      equal(f.receipts, [], "Selection failure did not try to write a receipt");
      await f.unchanged();
    }],
    [kind + " catalog fault has no item blame", async adapter => {
      const f = await fixture(adapter, kind, 3);
      equal(await f.run({ fault: "catalog" }), { ...failure("internal_error"), blame: "none" }, "Catalog failure has no item blame");
      equal(f.reads(), { items: 0, catalog: 1 }, "Catalog failed after selection and before item reads");
      equal(f.receipts, [], "Catalog failure did not try to write a receipt");
      await f.unchanged();
    }],
    [kind + " transient snapshot fault leaves every item pending", async adapter => {
      const f = await fixture(adapter, kind, 1);
      equal(await f.run({ readCode: "statement_timeout" }), failure("statement_timeout"), "Transient fault has no blame or receipt");
      equal(f.receipts, [], "Transient fault did not try to write a receipt");
      await f.unchanged();
    }],
    [kind + " failed receipt write returns the original snapshot fault", async adapter => {
      const f = await fixture(adapter, kind, 1);
      equal(await f.run({ readCode: "internal_error", receiptCode: "statement_timeout" }),
        { ...failure("internal_error"), blame: "none" }, "Receipt error cannot replace the original snapshot fault");
      equal(f.receipts, [{ ids: f.ids, code: "internal_error", guards: f.picked, options: { guardsOnly: true } }],
        "Exactly one guarded receipt was attempted");
      await f.unchanged();
    }],
  );
  for (const fault of /** @type {const} */ (["model", "apply"])) {
    topicBatchBlameCases.push([kind + " " + fault + " fault retains the existing receipt behavior", async adapter => {
      const f = await fixture(adapter, kind, 1);
      const code = fault === "model" ? "classification_failed" : "invalid_input";
      const result = await f.run({ fault });
      equal(f.receipts, [{ ids: f.ids, code, guards: f.picked, options: undefined }], "Existing guarded write is preserved");
      equal(await f.attempts(), [f.originalAttempts[0] + 1], "Exactly one failed attempt was persisted");
      equal(await f.pending(), [], "Terminal failure removed the item from the queue");
      equal(await f.indexRevision(), f.originalIndex, "Failure receipt did not advance the index");
      equal(result, { status: "failed", error: { code, retryable: new CoreError(code).retryable } },
        "Model and apply failures retain the exact result shape");
      equal(await f.run({ fault: "pending" }), { ...failure("internal_error"), blame: "none" },
        "A subsequent snapshot failure includes its attribution");
    }]);
  }
}
