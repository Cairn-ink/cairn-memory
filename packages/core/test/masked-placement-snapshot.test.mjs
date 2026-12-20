import { test } from "node:test";
import assert from "node:assert/strict";
import { placePending, placePendingCards } from "../src/index.mjs";

const scope = { owner: "notebook", namespace: null };
const memory = { id: "ledger", revision: 1, kind: "fact", text: "Cobalt stock on Thursday" };
const card = { id: "stock", scope, contentHash: "hash", title: "Weekly inventory", body: "Friday deliveries",
  origin: "import", sourceMessage: null, sourceMemories: [] };
const title = "Tamarind workshop";

for (const kind of ["memory", "card"]) {
  for (const change of ["pending", "title", "clean"]) {
    test(kind + " source refresh with unchanged revisions at pre-send, " + change, async () => {
      let marked = false, active = false;
      const requests = [];
      const uow = { async run(owner, options, fn) {
        assert.equal(active, false);
        active = true;
        try { return await fn({ marked }); } finally { active = false; }
      } };
      const hidden = tx => tx.marked && change === "pending";
      const placement = {
        async pending(tx) { return hidden(tx) ? [] : [{ memoryId: memory.id, revision: memory.revision }]; },
        async pendingCards(tx) { return hidden(tx) ? [] : [{ cardId: card.id, contentHash: card.contentHash }]; },
        async catalog(tx) {
          return { ownerMarked: tx.marked, indexRevision: 7, exhausted: true,
            items: [{ id: "t1", level: "L1", title: tx.marked && change === "title" ? null : title }] };
        },
        async markFailed() {}, async markCardsFailed() {},
        async applyPlacement() { return {}; }, async applyCardPlacement() { return {}; },
      };
      const gate = { async assertOpen(owner, phase) { if (phase === "pre-send") marked = true; } };
      const model = { contextWindow: 8192, countTokens: () => 1, async call(...args) {
        assert.equal(active, false);
        requests.push(JSON.stringify(args));
        return { items: [{ memoryId: "m0", parentIds: [] }] };
      } };
      const options = { scope, uow, placement, gate, model };
      const result = kind === "memory" ? await placePending({ ...options, memories: {
        async get() { return memory; }, async readRevision() { return { revision: 1 }; },
      } }) : await placePendingCards({ ...options, documentCards: {
        async get() { return card; },
        async visibilityInputs(tx, requestedScope, refs) {
          return refs.map(() => ({ card, requestedScope, memoryStates: new Map(), textFacts: [] }));
        },
      }, fence: { async assertVisible(tx, selection, refs) { return refs; } } });
      assert.equal(marked, true);
      if (change === "clean") {
        assert.ok(requests.length);
        for (const request of requests) {
          assert.ok(request.includes(title));
          assert.ok(request.includes(kind === "memory" ? memory.text : card.body));
        }
      } else {
        assert.deepEqual(requests, []);
        assert.equal(result.status, "failed");
      }
    });
  }
}
