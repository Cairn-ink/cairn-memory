import assert from "node:assert/strict";
import { test } from "node:test";
import { caseSpecs, runMaskSequences } from "@cairn-ink/conformance/mask-sequence";
import { env } from "./mask-sequence-fixture.mjs";

function inject(fault) {
  return {
    ...env,
    async open(spec) {
      const opened = await env.open(spec);
      const { storage } = opened;
      const { documentCards, memories } = storage;
      let added = false;
      return { ...opened, storage: {
        ...storage,
        documentCards: {
          ...documentCards,
          async list(...args) {
            const rows = await documentCards.list(...args);
            if (fault === "filter") return rows.filter(card => card.origin !== "manual");
            if (fault === "contact" && !rows.length) return [{ metadata: { contact: "guide@example.net" } }];
            return rows;
          },
          get: (...args) => fault === "get" && added ? null : documentCards.get(...args),
        },
        memories: {
          ...memories,
          insert(tx, scope, row, receipts, now) {
            added = row.text === "Independent receipt for the shutters.";
            return memories.insert(tx, scope, row, added && fault === "drop" ? [] : receipts, now);
          },
        },
      } };
    },
    async seedLinkedCard(...args) {
      const seeded = await env.seedLinkedCard(...args);
      if (fault === "noop") seeded.addReceipt = async () => seeded.anchor;
      return seeded;
    },
  };
}

for (const [fault, id, expected] of [
  ["filter", "sentence limit-manual", /before manual\/list/],
  ["get", "sentence erase", /addReceipt router\/get/],
  ["contact", "sentence conflict", /mask:router\/list/],
  ["drop", "ancestor fence", /one additional receipt/],
  ["noop", "ancestor fence", /one additional receipt/],
]) {
  test("mask sequences reject " + fault, async () => {
    const spec = caseSpecs(env).find(spec => spec.id === id);
    assert.ok(spec);
    await assert.rejects(runMaskSequences(inject(fault), [spec]), error => {
      const [failure] = error.actual;
      assert.equal(failure.status, fault === "contact" ? "fails" : "invalid");
      assert.match(JSON.stringify(failure), expected);
      return true;
    });
  });
}
