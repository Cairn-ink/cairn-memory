import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { captureBatch, checkAbsent, fixture, mixed, omitted } from "./helpers/oversize-batch.mjs";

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

async function snapshot(control) {
  const storage = createMemoryAdapter({ capabilities: { rawArchive: true, documentCards: true } });
  const inspect = async () => checkAbsent(await storage.harness.dump());
  const calls = await captureBatch(storage, { control, inspect });
  const [{ rows, rawRows, documentCards }] = await storage.harness.dump();
  assert.deepEqual(rawRows.map(r => r.messageId).sort(), ["first", "last", "middle"]);
  assert.deepEqual(documentCards, []);
  const memories = rows.map(({ row, receipts }) => ({
    text: row.text, receipts: receipts.map(({ id, ...receipt }) => receipt),
  })).sort((a, b) => a.text.localeCompare(b.text));
  assert.deepEqual(memories.map(m => [m.text, m.receipts.map(r => r.messageId)]), [
    ["The bench is green.", ["last"]], ["The garden gate is red.", ["first"]], ["The shed is blue.", ["middle"]],
  ]);
  return { memories, ...calls };
}

test("omitting one oversized source preserves the other memories and receipts", async () => {
  assert.equal(mixed[1].content.length, 20_000);
  assert.equal(omitted.content.length, 20_001);
  assert.deepEqual(await snapshot(false), await snapshot(true));
});

test("an oversized source cannot hide invalid input or duplicate ids", async () => {
  const { enqueue, diagnostics } = fixture(createMemoryAdapter());
  for (const change of [{ id: "" }, { id: "first" }, { role: "system" }, { content: 42 },
    { occurredAtMs: false }, { content: omitted.content + "\ud800" }]) {
    await assert.rejects(enqueue([mixed[0], { ...omitted, ...change }]), { code: "invalid_input" });
  }
  await assert.rejects(enqueue([omitted, { ...omitted, id: "second" }]), { code: "invalid_input" });
  assert.deepEqual(diagnostics, []);
});

test("the configured UTF-16 limit applies independently to each source", async () => {
  const { enqueue, load, diagnostics } = fixture(createMemoryAdapter(), 2);
  const short = { ...mixed[0], content: "🌱" };
  assert.deepEqual(await enqueue([mixed[1], short, mixed[3]]), { status: "accepted" });
  assert.deepEqual((await load()).messages, [short]);
  assert.deepEqual(diagnostics.map(e => e.reason), Array(2).fill("capture_message_oversize"));
});
