import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createMemoryService } from "../src/service/index.mjs";
import { serviceFake } from "./helpers/service-fake.mjs";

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

test("read can omit receipts even when the memory adapter returns them", async () => {
  const scope = { owner: "owner", namespace: null };
  const storage = createMemoryAdapter({ capabilities: { inspect: true } });
  const receipts = [{ client: "fixture", sessionId: "session", messageId: "turn", role: "user", occurredAtMs: 10 }];
  const { id } = await storage.uow.run(scope.owner, {}, tx => storage.memories.insert(tx, scope, {
    text: "Cedar cabinet", textHash: "sha256:" + "a".repeat(64), kind: "fact", origin: "explicit",
    embedding: { model: "fixture", vector: [1, 0] }, confidence: 1, source: { kind: "mcp", client: null, sessionId: null },
  }, receipts, 20));
  const { deps } = serviceFake({ recall: true });
  const service = config => createMemoryService({ ...deps, storage, config });
  const normal = service({});
  const ref = { type: "memory", id };
  const result = await normal.read(scope, ref);
  assert.equal(result.status, "found");
  assert.deepEqual(result.receipts, receipts);
  assert.deepEqual(result.sourceDates, { firstMs: 10, lastMs: 10 });

  const omit = service({ readReceipts: false });
  assert.deepEqual(await omit.read(scope, ref), { ...result, receipts: [], sourceDates: null });
  for (const rows of [
    async api => (await api.find(scope, "cedar", { kinds: ["memory"] })).memories,
    async api => (await api.recall(scope, "cedar", { mode: "search" })).items,
  ]) {
    assert.deepEqual(await rows(normal), [result.item]);
    assert.deepEqual(await rows(omit), [result.item]);
  }
  assert.deepEqual(await normal.read(scope, ref), result);
  assert.throws(() => service({ readReceipts: "false" }), { code: "invalid_input" });
});
