import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { checkAbsent, fixture, mixed, omitted, scope } from "./helpers/oversize-batch.mjs";
import { installFact } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";

// Core tests also run before the sibling adapter's dependencies are installed.
const adapterImports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(adapterImports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
} finally {
  resolver.deregister();
}

const [hit, , , clean] = mixed;

test("mark the forgotten survivor after an omission", async () => {
  const storage = createMemoryAdapter();
  const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
  await installFact({ storage, scope, write }, hit.content, "exact", null);
  const p = storage.capture;
  let binding;
  const capture = { ...p, bindSourceCopies(tx, key, copies, eligible) {
    const mark = p.bindSourceCopies(tx, key, copies, eligible);
    return positions => {
      binding = [copies.map(m => m.id), eligible, positions];
      mark(positions);
    };
  } };
  const { enqueue, load } = fixture({ ...storage, capture });
  assert.equal((await enqueue([omitted, hit, clean])).status, "accepted");
  const { key, messages } = await load();
  assert.deepEqual(messages, [{ ...hit, content: "" }, clean]);
  const probes = [{ ...hit, content: clean.content }, clean];
  const veto = await write(tx => p.deniedModelPositions(tx, key, probes));
  assert.deepEqual({ binding, veto }, {
    binding: [[hit.id, clean.id], [0, 1], [0]], veto: [0]
  });
});

test("admission preparation sees only survivors", async () => {
  const storage = createMemoryAdapter();
  const p = storage.capture;
  const calls = [];
  const capture = { ...p, prepareSourceDenials(tx, key, copies) {
    calls.push(structuredClone([key, copies]));
    return p.prepareSourceDenials(tx, key, copies);
  } };
  const { enqueue, load } = fixture({ ...storage, capture });
  assert.equal((await enqueue([hit, omitted, clean])).status, "accepted");
  checkAbsent(calls);
  assert.deepEqual(calls, [[(await load()).key, [hit, clean]]]);
});
