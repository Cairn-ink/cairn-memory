import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { buildDocumentCard, documentCardEmbeddingText, documentCardSearchText } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { RAW_MESSAGE_MAX_UNITS } from "../src/capture/raw-limit.mjs";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

// Core tests run before sibling package dependencies are installed.
const imports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/service", new URL("../src/service/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(imports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter, assemblyClock, fixtureCount, formatAssembly;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
  ({ assemblyClock, fixtureCount, formatAssembly } = await import("../../conformance/src/context-assembly-cases.mjs"));
} finally {
  resolver.deregister();
}

const title = "Remember this garden guide.";
const firstLine = "Water the seedlings in the morning.";
const head = title + "\n" + (firstLine + "\n").repeat(80).trimEnd();
const detail = "Moonflowers bloom beside the gate.";
const body = (head + "\n\n").padEnd(8_000 - detail.length - 1, "Inspect the seedlings.\n".repeat(60) + "x") +
  "\n" + detail;
const embeddingText = title + "\n\n" + head;
const selection = { client: "fixture", sessionId: "garden", eventId: "save" };
const message = content => ({ id: "guide", role: "user", content, occurredAtMs: 100 });

test("long messages keep the full redacted body and reject redaction over the Raw limit", async () => {
  const session = { scope, client: selection.client, canonicalSessionKey: selection.sessionId };
  const input = body.replace(firstLine, "api_key=toy-value".padEnd(firstLine.length, " "));
  assert.equal(input.length, 8_000);
  const built = await buildDocumentCard(message(input), session);
  assert.deepEqual(built.drops, {});
  assert.equal(built.card.body, body.replace(firstLine, "api_key=[REDACTED]"));

  const raw = "api_key=toy-value\n".padEnd(RAW_MESSAGE_MAX_UNITS, "a");
  for (const oversized of [raw, "a".repeat(RAW_MESSAGE_MAX_UNITS + 1)]) {
    assert.deepEqual(await buildDocumentCard(message(oversized), session), { card: null, drops: { oversize: 1 } });
  }
});

test("embedding text preserves the 4,000-unit boundary and prefers a paragraph break for long bodies", () => {
  const exact = { title, body: body.slice(0, 4_000) };
  assert.equal(documentCardEmbeddingText(exact), documentCardSearchText(exact));
  assert.equal(body.length, 8_000);
  const embedded = documentCardEmbeddingText({ title, body });
  assert.equal(embedded, embeddingText);
  assert.ok(embedded.slice(title.length + 2).length <= 4_000);
});

test("embedding heads fall back to line breaks, sentence ends, and complete code points", () => {
  const prefix = "a".repeat(2_500);
  const tail = "z".repeat(4_000);
  assert.equal(documentCardEmbeddingText({ title: null, body: "\n\n" + prefix + "\nLater! " + tail }), "\n\n" + prefix);
  assert.equal(documentCardEmbeddingText({ title: null, body: prefix + ". " + tail }), prefix + ".");
  const noBreak = "a".repeat(3_999);
  assert.equal(documentCardEmbeddingText({ title: null, body: noBreak + "😀" + tail }), noBreak);
});

async function captureGuide() {
  const storage = createMemoryAdapter({
    capabilities: { documentCards: true, rawArchive: true, contextRead: true, inspect: true },
    documentCardSearch: true,
  });
  const { deps } = serviceFake({ writes: true, capture: true, hasKey: false });
  const sent = [];
  const service = createMemoryService({
    ...deps, storage, clock: assemblyClock(), model: null, config: { documentCards: { enabled: true } },
    embedder: { ...deps.embedder, async embed(texts) {
      sent.push(...texts);
      return texts.map(() => Float32Array.of(1));
    } },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
  });
  assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages: [message(body)] }), { status: "accepted" });
  assert.equal((await service.runCapture(scope, selection)).status, "done");
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  const cards = await read(tx => storage.documentCards.list(tx, scope));
  assert.equal(cards.length, 1);
  return { service, storage, read, card: cards[0], sent, model: deps.embedder.model };
}

test("capture embeds the head and stores one full card with a searchable vector", async () => {
  const { storage, read, card, sent, model } = await captureGuide();
  assert.deepEqual(sent, [embeddingText]);
  assert.equal(card.body, body);
  const vector = await read(tx => storage.documentCardCandidates.vector(tx,
    { owner: scope.owner, namespaces: [scope.namespace] }, Float32Array.of(1), model, 10));
  assert.deepEqual(vector.rows.map(({ ref, distance }) => [ref.id, distance]), [[card.id, 0]]);
  assert.deepEqual(vector.coverage, { eligible: 1, embedded: 1, complete: true });
});

test("Context Read excerpts a matching tail under budget and readCard returns the full body", async () => {
  const { card, service } = await captureGuide();
  const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  const input = { query: "Moonflowers", types: ["card"], intent: "current", raw: false };
  const maxTokens = 90;
  const result = await service.readContext(readSet, { ...input, budget: { maxTokens, maxItems: 1 } });
  assert.equal(result.assembly.items.length, 1);
  const [item] = result.assembly.items;
  assert.equal(item.ref.id, card.id);
  assert.ok(item.body.includes(detail));
  assert.ok(item.body.length < body.length);
  assert.equal(result.diagnostics.omitted.oversized, 0);
  assert.equal(result.diagnostics.omitted.items, 0);
  assert.ok(result.diagnostics.budget.used <= maxTokens);

  const whole = await service.readContext(readSet, input);
  assert.equal(whole.assembly.items[0].body, title + "\n" + body);
  const read = await service.readCard(scope, card.id);
  assert.equal(read.status, "found");
  assert.equal(read.card.body, body);
});
