import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { captureBatch, checkAbsent, checkEqual, fixture, mixed, omitted } from "./helpers/oversize-batch.mjs";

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
  checkEqual(rawRows.map(r => r.messageId).sort(), ["first", "last", "middle"], "archived ids");
  checkEqual(documentCards, [], "document cards");
  const memories = rows.map(({ row, receipts }) => ({
    text: row.text, receipts: receipts.map(({ id, ...receipt }) => receipt),
  })).sort((a, b) => a.text.localeCompare(b.text));
  checkEqual(memories.map(m => [m.text, m.receipts.map(r => r.messageId)]), [
    ["The bench is green.", ["last"]], ["The garden gate is red.", ["first"]], ["The shed is blue.", ["middle"]],
  ], "memory receipts");
  return { memories, ...calls };
}

test("omitting one oversized source preserves the other memories and receipts", async () => {
  assert.equal(mixed[1].content.length, 20_000);
  assert.equal(omitted.content.length, 20_001);
  checkEqual(await snapshot(false), await snapshot(true), "survivor control");
});

test("independent admissions ignore omitted content in the digest", async () => {
  async function digest(content) {
    const { enqueue, load } = fixture(createMemoryAdapter());
    checkEqual(await enqueue([mixed[0], { ...omitted, content }]), { status: "accepted" }, "fresh admission");
    const { key } = await load();
    assert.ok(typeof key.payloadDigest === "string" && key.payloadDigest.length === 64, "stored digest");
    return key.payloadDigest;
  }
  checkEqual(await digest(omitted.content), await digest("!".repeat(21_000)), "omitted content independence");
});

test("an oversized source cannot hide invalid input or duplicate ids", async () => {
  const { enqueue, diagnostics } = fixture(createMemoryAdapter());
  for (const change of [{ id: "" }, { id: "first" }, { role: "system" }, { content: 42 },
    { occurredAtMs: false }, { content: omitted.content + "\ud800" }]) {
    await assert.rejects(enqueue([mixed[0], { ...omitted, ...change }]), { code: "invalid_input" });
  }
  await assert.rejects(enqueue([omitted, { ...omitted, id: "second" }]), { code: "invalid_input" });
  checkEqual(diagnostics, [], "invalid batch diagnostics");
});

test("the configured UTF-16 limit applies independently to each source", async () => {
  const { enqueue, load, diagnostics } = fixture(createMemoryAdapter(), 2);
  const short = { ...mixed[0], content: "🌱" };
  checkEqual(await enqueue([mixed[1], short, mixed[3]]), { status: "accepted" }, "custom limit admission");
  checkEqual((await load()).messages, [short], "custom limit survivors");
  checkEqual(diagnostics.map(e => e.reason), Array(2).fill("capture_message_oversize"), "custom limit diagnostics");
});
