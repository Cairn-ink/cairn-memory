import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createMemoryService } from "../src/service/index.mjs";

const coreImports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(coreImports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
} finally {
  resolver.deregister();
}

const scope = { owner: "owner", namespace: null };
const selection = { client: "client", sessionId: "session", eventId: "event" };
const source = content => ({ id: "message", role: "user", content, occurredAtMs: 10 });
const fact = content => ({ content, kind: "fact", confidence: 0.9, sourceIndices: [0] });
const limitOf = request => request.schema.properties.items.maxItems;
const facts = (count, subject = "Cabinet") => Array.from({ length: count }, (_, index) =>
  fact(`${subject} ${index + 1} has a brass latch.`));
const contents = items => items.map(item => item.content);
const diagnostic = reason => ({ version: 1, stage: "extract", layer: "core_validation", reason });
const overLimit = diagnostic("extraction_items_over_limit");

function fixture(reply, { ledger = false, document = false } = {}) {
  const diagnostics = [];
  const limits = [];
  const rows = [];
  const adapter = createMemoryAdapter({ capabilities: {
    rawArchive: document, documentCards: document, contextRead: ledger, inspect: ledger,
  } });
  const storage = ledger ? {
    ...adapter,
    capabilities: { ...adapter.capabilities, quantityLedger: true },
    quantityLedger: {
      async listForMemory(_tx, _scope, id) { return rows.filter(row => row.memoryId === id); },
      async put(_tx, _scope, written) { rows.push(...written); return { inserted: written.length }; },
    },
  } : adapter;
  const countTokens = text => Math.ceil(text.length / 2);
  const service = createMemoryService({
    storage,
    diagnostics: event => diagnostics.push(event),
    config: { documentCards: { enabled: document }, quantityLedger: { enabled: ledger } },
    model: { model: "scripted", contextWindow: 32_768, countTokens,
      async call(stage, request) {
        assert.equal(stage, "extract");
        limits.push(limitOf(request));
        return reply(request, limits.length - 1);
      },
    },
    embedder: { model: "fixture", dimensions: 1,
      async embed(texts) { return texts.map(() => Float32Array.of(1)); },
    },
    clock: {
      nowMs: () => 1000,
      monotonicMs: () => performance.now(),
      sha256Hex: text => createHash("sha256").update(text).digest("hex"),
      hmacHex() { assert.fail("Unexpected keyed hash"); },
    },
    tokens: { countTokens },
    gate: { async assertOpen() {} },
  });
  return {
    diagnostics, limits, rows,
    async run(content = "These are the notes for the cabinet inventory.") {
      assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages: [source(content)] }),
        { status: "accepted" });
      return service.runCapture(scope, selection, document ? { document: true } : undefined);
    },
    async stored(result) {
      assert.equal(result.status, "done");
      const refs = result.result.memories.map(({ id }) => ({ id, namespace: scope.namespace, type: "memory" }));
      const stored = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
        storage.hydrate.hydrate(tx, { owner: scope.owner, namespaces: [scope.namespace] }, refs, "read"));
      const { items } = await service.exportMemories(scope, { cursor: null, limit: 50 });
      assert.deepEqual(items.map(({ id }) => id).sort(), refs.map(({ id }) => id).sort());
      return stored.map(({ memory }) => memory.text);
    },
  };
}

test("L1 keeps the first items of an over-limit reply in model order", async () => {
  const f = fixture(request => ({ items: facts(limitOf(request) + 2) }));
  const result = await f.run();
  assert.equal(f.limits.length, 1);
  assert.deepEqual(await f.stored(result), contents(facts(f.limits[0])));
  assert.deepEqual(f.diagnostics, [overLimit]);
});

test("L2 ignores malformed dropped entries and rejects malformed retained entries", async () => {
  const tail = fixture(request => ({ items: [...facts(limitOf(request)), null] }));
  assert.deepEqual(await tail.stored(await tail.run()), contents(facts(tail.limits[0])));
  assert.deepEqual(tail.diagnostics, [overLimit]);

  const prefix = fixture(request => ({ items: [null, ...facts(limitOf(request))] }));
  assert.deepEqual(await prefix.run(), { status: "failed", code: "invalid_model_output" });
  assert.ok(prefix.diagnostics.some(event => event.reason === "invalid_extraction_item_shape"));
});

test("L2 rejects sparse arrays and invalid reply shapes", async () => {
  for (const reply of [
    request => ({ items: [...facts(limitOf(request)), , null] }),
    () => ({ items: {} }),
    () => null,
  ]) {
    const f = fixture(reply);
    assert.deepEqual(await f.run(), { status: "failed", code: "invalid_model_output" });
    assert.deepEqual(f.diagnostics, [diagnostic("invalid_extraction_output_shape")]);
  }
});

test("L3 applies the limit independently to each segmented request", async () => {
  const parts = [
    "## Cabinet inventory\n".padEnd(5999, "x") + "\n",
    "## Drawer inventory\n".padEnd(5399, "x") + "\n",
  ];
  const replies = [facts(14), facts(12, "Drawer")];
  const f = fixture((request, index) => {
    assert.equal(request.input.messages[0].content, parts[index]);
    return { items: replies[index] };
  });
  const result = await f.run(parts.join(""));
  assert.deepEqual(f.limits, [13, 11]);
  assert.deepEqual(await f.stored(result), contents([...replies[0].slice(0, 13), ...replies[1].slice(0, 11)]));
  assert.deepEqual(f.diagnostics, [overLimit, overLimit]);
});

test("L4 keeps the quantity for a retained item and drops the quantity for a dropped item", async () => {
  const tea = "I paid $6 for tea.";
  const coffee = "I paid $8 for coffee.";
  const f = fixture(request => {
    assert.ok(request.schema.properties.quantities);
    const limit = limitOf(request);
    const kept = { item: 0, kind: "record", measure: "spend", value: 6, unit: "USD",
      category: "tea", group: "food", period: "none", comparator: "none" };
    return {
      items: [fact(tea), ...facts(limit - 1), fact(coffee)],
      quantities: [kept, { ...kept, item: limit, value: 8, category: "coffee" }],
    };
  }, { ledger: true });
  const result = await f.run(`${tea} ${coffee}`);
  assert.deepEqual(await f.stored(result), [tea, ...contents(facts(f.limits[0] - 1))]);
  assert.deepEqual(f.rows.map(({ memoryId, category, value }) => [memoryId, category, value]),
    [[result.result.memories[0].id, "tea", 6]]);
  assert.deepEqual(f.diagnostics.filter(event => event.stage === "extract" && event.layer === "core_validation"),
    [diagnostic("invalid_extraction_quantity"), overLimit]);
});

test("L5 keeps the first items of an over-limit reply in a document run", async () => {
  const f = fixture(request => ({ items: facts(limitOf(request) + 2), quantities: [] }),
    { document: true, ledger: true });
  const result = await f.run("Cabinet inventory\n\n" + "The workshop needs more storage for small tools. ".repeat(7).trim());
  assert.equal(f.limits.length, 1);
  assert.deepEqual(await f.stored(result), contents(facts(f.limits[0])));
  assert.equal(result.result.cards.length, 1);
  assert.deepEqual(f.diagnostics, [overLimit]);
});

test("L6 keeps every item at the exact limit without a diagnostic", async () => {
  const f = fixture(request => ({ items: facts(limitOf(request)) }));
  const result = await f.run();
  assert.equal(f.limits.length, 1);
  assert.deepEqual(await f.stored(result), contents(facts(f.limits[0])));
  assert.deepEqual(f.diagnostics, []);
});
