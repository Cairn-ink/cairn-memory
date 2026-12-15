import { seedLinkedCard } from "../../conformance/test/linked-card-masking-cases.mjs";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import * as assembly from "@cairn-ink/conformance/context-assembly";
import {
  CAPTURE_NOW_MS, MEMORY_RECEIPT_SCAN, NAMESPACE_FILLER, runMaskSequences,
} from "@cairn-ink/conformance/mask-sequence";
import { receiptAddressKey } from "../src/receipt-read-safety.mjs";

// Expose the unit of work so the runner can record marker state, as card-proof-root-markers.test.mjs does.
const entry = new URL("../src/index.mjs?scopedState", import.meta.url).href;
const original = new URL("../src/unit-of-work.mjs", import.meta.url).href;
const fixture = `${original}?scopedState`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(context.parentURL === entry && specifier === "./unit-of-work.mjs" ? fixture : specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== fixture) return nextLoad(url, context);
    const source = `import { createUnitOfWork as create } from ${JSON.stringify(original)};
      export * from ${JSON.stringify(original)};
      export let work;
      export function createUnitOfWork(...args) { return work = create(...args); }`;
    return { format: "module", source, shortCircuit: true };
  },
});
let createMemoryAdapter, scoped;
try {
  ({ createMemoryAdapter } = await import(entry));
  scoped = await import(fixture);
} finally {
  hooks.deregister();
}

const env = {
  seedLinkedCard,
  name: "memory",
  assembly,
  context: true,
  conflictMarker: true,
  // The session join returns nothing for a card without a primary source (src/document-cards.mjs:375-395, at :394).
  manualSessionReason: "the session join skips a card without a primary source (src/document-cards.mjs:394)",
  fillers: [{ ...NAMESPACE_FILLER, bound: MEMORY_RECEIPT_SCAN, counter: "scan" }],
  bounds: {
    receiptScan: "MAX_RECEIPT_SCAN = 16384, packages/adapter-memory/src/context-raw-read.mjs:15; " +
      "receiptLinks counts 1 + receipts for every row of the namespace and returns null past it (69-81)",
  },
  async open(spec) {
    const storage = createMemoryAdapter({
      capabilities: { contextRead: true, documentCards: true, rawArchive: true, rationaleEdges: false },
      ...(["withdrawal", "late-capture"].includes(spec.action) && { now: () => CAPTURE_NOW_MS }),
    });
    const { port } = scoped.work;
    return {
      storage,
      scope: field => ({ owner: "fixture", namespace: field === "sentence" ? null : "project\0" + randomUUID() }),
      inspect(scope, address, { expected }) {
        const { owner, namespace } = scope;
        const { client, sessionId, messageId } = address;
        const rawKey = JSON.stringify([owner, namespace, client, sessionId, messageId]);
        const addressKey = receiptAddressKey(namespace, address);
        return storage.uow.run(owner, { readOnly: true }, tx => port(tx, scope, false, state => {
          const markers = [];
          if (state.rawConflicts.has(rawKey)) markers.push("card-conflict");
          if (state.cardReceiptWithdrawals?.has(addressKey)) markers.push("card-receipt-withdrawn");
          if (state.receiptDenials.has(addressKey)) markers.push("receipt-denied");
          if (state.receiptDenials.has("forgotten-memory:" + addressKey)) markers.push("forgotten-memory");
          let receipts = 0, scan = 0;
          for (const { receipts: stored } of state.rows.get(namespace)?.values() ?? []) {
            scan += 1 + stored.length;
            receipts += stored.filter(receipt => receipt.client === client && receipt.sessionId === sessionId &&
              receipt.messageId === messageId).length;
          }
          const content = state.rawRows.get(rawKey)?.content;
          return {
            raw: content === undefined ? "absent" : content === expected ? "original" : content === "" ? "blank" : "other",
            fenced: state.rawFences.has(JSON.stringify([namespace, client, sessionId])), markers, receipts, scan,
          };
        }));
      },
      async close() {},
    };
  },
};

test("masked cards stay withheld through later state changes (memory)", { timeout: 3_600_000 },
  () => runMaskSequences(env));
