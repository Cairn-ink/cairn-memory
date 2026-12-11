import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "./context-assembly-cases.mjs";
import { documentCardLinkFixture } from "./document-card-for-memories-cases.mjs";
import { check, equal, rejects } from "./support.mjs";

/** @import { ContextReadSet, ReadCompactContextV2Input, ReadContractStorage, StoredDocumentCardRecord } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

const v2 = "context-compact-v2";
const v1 = "memory-compact-v1";
/** @type {ReadCompactContextV2Input} */
const request = { query: "albatross", types: ["memory", "card"], intent: "current", raw: false, representation: v2,
  semantic: false, deadlineMs: 5000 };

/** @param {CaseContext} ctx */
function fixture(ctx) {
  const storage = /** @type {ReadContractStorage<StoredDocumentCardRecord>} */ (ctx.adapter);
  check(storage.contextRead, "Expected Context Read store");
  const { scope, ...links } = documentCardLinkFixture(ctx);
  /** @type {ContextReadSet} */
  const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  const { readContext, fetchEvidence } = createMemoryService({
    storage, clock: assemblyClock(), config: {},
    model: { model: "unused", contextWindow: 1, countTokens: () => 0,
      async call() { throw new Error("Context Read used the model"); } },
    embedder: null, gate: { async assertOpen() {} }, tokens: { countTokens: () => 0 },
    contextReadFormat: formatAssembly, contextReadCounter: { count: fixtureCount },
  });
  check(readContext && fetchEvidence, "Expected Context Read service entries");
  return { scope, ...links,
    read: () => readContext(readSet, request),
    readV1: () => readContext(readSet, { ...request, representation: v1, types: ["memory"] }),
    /** @param {string} snapshot @param {typeof v1 | typeof v2} [representation] */
    fetch: (snapshot, representation = v2) => fetchEvidence(readSet, { snapshot, representation }),
  };
}

/** @param {number} number @param {string} title @param {ConformanceCase["run"]} run @returns {ConformanceCase} */
function readCase(number, title, run) {
  return {
    id: `T-CONTEXT-COMPACT-V2-${number}`, title, needs: ["contextRead"], requests: { documentCards: true },
    async run(ctx) {
      if (typeof ctx.adapter.documentCards?.cardsForMemories !== "function") return "cardsForMemories is optional";
      return run(ctx);
    },
  };
}

export const CONTEXT_READ_COMPACT_V2_CASES = [
  readCase(1, "compact context attaches linked documents without changing the memory pack", async ctx => {
    const f = fixture(ctx);
    const memoryText = "Albatross nest measurements.";
    const first = await f.memory(memoryText);
    const second = await f.memory("The shoreline is rocky.");
    const linked = await f.card("linked", [first, second]);
    await f.card("lexical-only", [], "Albatross albatross field notes.");
    await f.card("outside-pack", [second], "Albatross observations from another log.");
    const before = await f.readV1();
    const after = await f.read();
    equal(after.assembly.items, [...before.assembly.items, { date: null, body: linked.title + "\n" + linked.body }],
      "Only the linked card from the packed memory appears");
    equal(after.diagnostics.items[0], before.diagnostics.items[0], "The memory details match v1");
    const detail = after.diagnostics.items[1];
    equal(detail?.ref.id, linked.id, "The attachment points at the linked card");
    equal(detail && "linkedFrom" in detail ? detail.linkedFrom : undefined, before.diagnostics.items[0]?.ref,
      "The card is attached to the packed source");
    check(after.snapshot && before.snapshot, "Both packs should have replayable snapshots");
    const fetched = await f.fetch(after.snapshot);
    equal(fetched.snapshot, after.snapshot, "A mixed snapshot replays byte for byte");
    equal(fetched.items.map(item => item.ref.id), [first.id, linked.id], "Fetch delivers both qualified refs");
    const v1Snapshot = before.snapshot, v2Snapshot = after.snapshot;
    await rejects(() => f.fetch(v1Snapshot), "snapshot_stale");
    await rejects(() => f.fetch(v2Snapshot, v1), "snapshot_stale");
  }),
  readCase(2, "compact context drops an attachment after a supporting memory is forgotten", async ctx => {
    const f = fixture(ctx);
    const primary = await f.memory("The albatross flies above the waves.");
    const support = await f.memory("The shore slopes to the west.");
    await f.card("both-sources", [primary, support]);
    const before = await f.read();
    const snapshot = before.snapshot;
    check(snapshot && before.assembly.items.length === 2, "Expected the memory and its linked card");
    await ctx.harness.seedFact(ctx.owner, {
      ...f.scope, kind: "identity", origin: "forget", actionId: crypto.randomUUID(), memoryId: support.id,
    });
    const after = await f.read();
    equal(after.assembly.items, (await f.readV1()).assembly.items, "The remaining memory is delivered without the card");
    await rejects(() => f.fetch(snapshot), "snapshot_stale");
  }),
];
