import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { normalizeForHash } from "../src/index.mjs";
import { contacts, negatives, shortRuns, secrets } from "./helpers/memory-redaction-corpus.mjs";
import { checkCrossover, crossoverPaths, redactionService } from "./helpers/memory-redaction-scenarios.mjs";

// Core tests can load the sibling adapter without an adapter dependency install.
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

const corpus = [...contacts, ...secrets, ...[...negatives, ...shortRuns].map(text => [text, text])];

test("capture, save and correction use stored masked text for embedding across the corpus", async () => {
  for (const [index, [raw, masked]] of corpus.entries()) {
    const f = redactionService(createMemoryAdapter());
    // Distinct claims avoid duplicates and provide context around bare values.
    const prefix = `Example at step ${index} follows: `;
    const content = prefix + raw;
    const expected = (prefix + masked).normalize("NFKC").replace(/\s+/gu, " ").trim();

    const [captured] = await f.capture(content);
    assert.equal((await f.read(captured.id)).text, expected, `capture case ${index}`);
    assert.equal(f.sends.at(-1), normalizeForHash(expected), `capture embedding for case ${index}`);

    const saved = await f.save(`Explicit save. ${content}`);
    const storedSave = await f.read(saved.item.id);
    assert.equal(saved.status, "saved", `save case ${index}`);
    assert.deepEqual(saved.item, storedSave, `save delivery for case ${index}`);
    assert.equal(storedSave.text, `Explicit save. ${expected}`, `stored save for case ${index}`);
    assert.equal(f.sends.at(-1), normalizeForHash(storedSave.text), `save embedding for case ${index}`);

    const patch = await f.correct(saved.item, `Updated text. ${content}`);
    const storedPatch = await f.read(saved.item.id);
    assert.equal(patch.status, "saved", `correction case ${index}`);
    assert.deepEqual(patch.item, storedPatch, `correction delivery for case ${index}`);
    assert.equal(storedPatch.text, `Updated text. ${expected}`, `stored correction for case ${index}`);
    assert.equal(f.sends.at(-1), normalizeForHash(storedPatch.text), `correction embedding for case ${index}`);
  }
});

test("document-enabled capture masks memories and every free-text quantity field", async () => {
  const adapter = createMemoryAdapter({ capabilities: { contextRead: true, documentCards: true } });
  const rows = [];
  const storage = {
    ...adapter,
    capabilities: { ...adapter.capabilities, quantityLedger: true },
    quantityLedger: {
      async listForMemory() { return []; },
      async put(_tx, _scope, entries) {
        rows.push(...entries);
        return { inserted: entries.length };
      },
    },
  };
  const f = redactionService(storage, { documentCards: { enabled: true }, quantityLedger: { enabled: true } });
  const expense = "Tea cost 6 USD. Send the receipt to office@example.net.";
  const [memory] = await f.capture(expense, expense, [{
    item: 0, kind: "record", value: 6, group: "food", period: "none", comparator: "none",
    measure: "Workshop 2025550143", unit: "USD (2025550143)", category: "token=small",
  }]);
  const masked = "Tea cost 6 USD. Send the receipt to [REDACTED].";
  assert.equal((await f.read(memory.id)).text, masked);
  assert.ok(f.sends.includes(normalizeForHash(masked)));
  assert.deepEqual(rows.map(({ measure, unit, category, value }) => [measure, unit, category, value]),
    [["Workshop [REDACTED]", "USD ([REDACTED])", "token=[REDACTED]", 6]]);
});

test("marker expansion keeps a valid extraction near the historical text limit", async () => {
  const f = redactionService(createMemoryAdapter());
  const input = "Contact labels: " + "a@b, ".repeat(110).trimEnd();
  const expected = input.replaceAll("a@b", "[REDACTED]");
  assert.ok(input.length < 600 && expected.length > 600);
  const [memory] = await f.capture(input);
  assert.equal((await f.read(memory.id)).text, expected);
  assert.equal(f.sends.at(-1), normalizeForHash(expected));
});

test("write policy checks each spelling even when the passage snapshot omits text facts", async () => {
  for (const path of crossoverPaths) {
    for (const legacy of [true, false]) {
      const adapter = createMemoryAdapter();
      const storage = { ...adapter, suppressions: { ...adapter.suppressions,
        async snapshot(...args) {
          return { ...await adapter.suppressions.snapshot(...args), passages: [] };
        },
      } };
      await checkCrossover(storage, path, legacy);
    }
  }
});
