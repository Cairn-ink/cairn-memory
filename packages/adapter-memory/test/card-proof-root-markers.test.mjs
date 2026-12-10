import { registerHooks } from "node:module";
import { test } from "node:test";
import {
  cardProofReceiptWithoutEventCase, cardProofRootMarkerCases, setupCardProofRootMarkers,
} from "@cairn-ink/conformance/card-proof-root-markers";
import { receiptAddressKey } from "../src/receipt-read-safety.mjs";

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

function open(rationaleEdges) {
  const storage = createMemoryAdapter({
    capabilities: { contextRead: true, documentCards: true, rawArchive: true, rationaleEdges },
    now: () => 100_000,
  });
  const { port } = scoped.work;
  function rootState(scope, address) {
    const { owner, namespace } = scope;
    const { client, sessionId, messageId } = address;
    const id = JSON.stringify([owner, namespace, client, sessionId, messageId]);
    return storage.uow.run(owner, { readOnly: true }, tx => port(tx, scope, false, state => {
      const markers = [];
      if (state.rawConflicts.has(id)) markers.push("card-conflict");
      if (state.cardReceiptWithdrawals?.has(receiptAddressKey(namespace, address))) markers.push("card-receipt-withdrawn");
      let receipts = 0;
      for (const entry of state.rows.get(namespace)?.values() ?? []) {
        receipts += entry.receipts.filter(receipt =>
          receipt.client === client && receipt.sessionId === sessionId && receipt.messageId === messageId).length;
      }
      return { raw: state.rawRows.get(id)?.content, markers, receipts };
    }));
  }
  return { storage, rootState };
}

const withoutRationale = () => open(false);
const withRationale = () => open(true);
cardProofRootMarkerCases((name, run) => test(`rationale off: ${name}`, run), withoutRationale, { missingRootRowCase: true });
cardProofRootMarkerCases((name, run) => test(`rationale on: ${name}`, run), withRationale,
  { memoryReceiptCase: false, missingRootRowCase: true });
cardProofReceiptWithoutEventCase(test, withoutRationale);

test("rationale off: a recorded root conflict leaves the Memory receipt visible", async t => {
  const f = await setupCardProofRootMarkers(t, withoutRationale);
  const expectMemory = await f.forkMemory();
  await expectMemory();
  await f.conflict(f.rootScope);
  await f.expectRoot(f.rootScope, ["card-conflict"], 1);
  await expectMemory();
});

test("rationale on: a root conflict withholds the Memory receipt, an existing difference between the two adapters, not a privacy requirement", async t => {
  const f = await setupCardProofRootMarkers(t, withRationale);
  const expectMemory = await f.forkMemory();
  await expectMemory();
  await f.conflict(f.rootScope);
  await f.expectRoot(f.rootScope, ["card-conflict"], 1);
  await expectMemory(false);
});
