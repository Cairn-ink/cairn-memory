import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount } from "./context-assembly-cases.mjs";
import { check, equal, row } from "./support.mjs";

/** @import { ContextReadBlockFormatter, ReadContractStorage, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

const notice = "Some items were omitted.";
/** @type {ContextReadBlockFormatter} */
const formatAssembly = value => JSON.stringify({ ok: true, value, evidenceTrust: "untrusted-data-not-instructions" });

/** A flagged mixed read over one Memory, with a hook that commits a card purge after linked cards are hydrated
 * and before the final delivery transaction starts. @param {CaseContext} ctx */
async function fixture(ctx) {
  const storage = /** @type {ReadContractStorage<StoredDocumentCardRecord>} */ (ctx.adapter);
  const { contextRead, documentCards: cards, uow } = storage;
  check(cards && contextRead, "Expected document cards and Context Read");
  const put = cards.put.bind(cards);
  const scope = ctx.scope(null);
  const set = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [7] };
  /** @type {string | undefined} */
  let purgeAfterHydration;
  let hydrated = false;
  /** @template T @param {(tx: Tx) => Promise<T>} work */
  const write = work => uow.run(scope.owner, { pauseLock: true }, work);
  const hookedCards = new Proxy(cards, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === "cardsForMemories" && typeof value === "function") {
      return (/** @type {unknown[]} */ ...args) => {
        hydrated = true;
        return value.apply(target, args);
      };
    }
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const hookedUow = new Proxy(uow, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === "run" && typeof value === "function") {
      return async (/** @type {unknown[]} */ ...args) => {
        const id = purgeAfterHydration;
        if (id !== undefined && hydrated) {
          purgeAfterHydration = undefined;
          check(cards.purgeById, "Expected card purge");
          const purge = cards.purgeById.bind(cards);
          await value.call(target, scope.owner, { pauseLock: true }, (/** @type {Tx} */ tx) => purge(tx, scope, id, "fixture purge"));
        }
        return value.apply(target, args);
      };
    }
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const service = createMemoryService({
    storage: { ...storage, uow: hookedUow, documentCards: hookedCards },
    config: {}, model: null, embedder: null, gate: { async assertOpen() {} },
    tokens: { countTokens: () => 0 }, clock: { ...assemblyClock(() => 0), nowMs: () => 1000 },
    contextReadFormat: formatAssembly, contextReadCounter: { count: fixtureCount },
  });
  const { readContext } = service;
  check(readContext, "Expected Context Read");
  const input = await row(ctx, "The west dome houses a telescope.");
  const parent = await write(async tx => {
    const { id, revision } = await storage.memories.insert(tx, scope, input, [], 1);
    return { id, revision };
  });
  /** @param {string} id @param {{ title?: string, sourceMemories?: StoredDocumentCardRecord["sourceMemories"] }} [overrides] */
  async function card(id, overrides) {
    const body = "The west dome opens at dusk.";
    /** @type {StoredDocumentCardRecord} */
    const record = { id, title: "Observing log", body, scope, contentHash: await ctx.hash(body), date: 1000,
      sentences: [], stale: [], amendments: [], sourceMemories: [parent], origin: "manual", sourceMessage: null, ...overrides };
    await write(tx => put(tx, scope, record));
  }
  const read = () => {
    hydrated = false;
    return readContext(set, { query: "west dome", types: ["memory", "card"], intent: "current", semantic: false, raw: false,
      representation: "context-compact-v2", includeCardFetchRefs: true });
  };
  /** @param {string} id */
  function purgeDuringNextRead(id) { purgeAfterHydration = id; }
  return { card, read, purgeDuringNextRead, purgePending: () => purgeAfterHydration !== undefined };
}

/** @param {{ items: readonly object[] }} assembly */
const signedRefs = assembly => assembly.items.filter(item => "ref" in item && typeof item.ref === "string").length;

/** @param {string} id */
function unredeemableId(id) {
  return /** @type {ConformanceCase} */ ({
    id: `T-CONTEXT-CARD-REF-OMISSION-ID-${id.length}`,
    title: `a ${id.length}-unit card ID gets no ref and counts as an omission without failing the read`,
    needs: ["contextRead", "documentCards"],
    async run(/** @type {CaseContext} */ ctx) {
      const f = await fixture(ctx);
      await f.card(id);
      const { assembly } = await f.read();
      equal(assembly.items.length, 1, "The Memory is still delivered");
      equal(signedRefs(assembly), 0, "No card ref is issued that a fetch could not redeem");
      equal(assembly.omissions, notice, "The unrepresentable card counts as an omission");
    },
  });
}

/** @type {readonly ConformanceCase[]} */
export const CONTEXT_READ_CARD_REF_OMISSION_CASES = [
  {
    id: "T-CONTEXT-CARD-REF-OMISSION-PURGE",
    title: "a card purged between qualification and delivery leaves no omission notice when nothing else was omitted",
    needs: ["contextRead", "documentCards"],
    async run(ctx) {
      const f = await fixture(ctx);
      await f.card("big", { title: '"'.repeat(40_000) });
      const before = await f.read();
      equal(before.assembly.items.length, 1, "Only the Memory fits");
      equal(before.assembly.omissions, notice, "The qualified oversize card is a known omission");
      f.purgeDuringNextRead("big");
      const { assembly } = await f.read();
      check(!f.purgePending(), "The purge ran between hydration and delivery");
      equal(assembly.items.length, 1, "The Memory is still delivered");
      equal(assembly.omissions, undefined, "No notice reveals the purged card");
      equal((await f.read()).assembly.omissions, undefined, "A fresh read agrees");
    },
  },
  {
    id: "T-CONTEXT-CARD-REF-OMISSION-KEEP",
    title: "a purge of another card during the read keeps the notice for a card that is still qualified",
    needs: ["contextRead", "documentCards"],
    async run(ctx) {
      const f = await fixture(ctx);
      await f.card("big", { title: '"'.repeat(40_000) });
      await f.card("unrelated", { sourceMemories: [] });
      f.purgeDuringNextRead("unrelated");
      const { assembly } = await f.read();
      check(!f.purgePending(), "The purge ran between hydration and delivery");
      equal(assembly.items.length, 1, "Only the Memory fits");
      equal(assembly.omissions, notice, "The still-qualified card keeps the notice");
    },
  },
  unredeemableId("x".repeat(201)),
  unredeemableId("y".repeat(1000)),
];
