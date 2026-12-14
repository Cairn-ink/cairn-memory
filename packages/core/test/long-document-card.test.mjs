import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { buildDocumentCard, documentCardEmbeddingText, documentCardSearchText } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { RAW_MESSAGE_MAX_UNITS } from "../src/routing/card.mjs";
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
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const readInput = { query: "Moonflowers", types: ["card"], intent: "current" };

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

async function captureGuide({ content = body, count = fixtureCount, clock = assemblyClock(), fingerprintKey = false } = {}) {
  const storage = createMemoryAdapter({
    capabilities: { documentCards: true, rawArchive: true, contextRead: true, contextRawRead: true, inspect: true, fingerprintKey },
    documentCardSearch: true,
  });
  const { deps } = serviceFake({ writes: true, capture: true, hasKey: false });
  const sent = [];
  const service = createMemoryService({
    ...deps, storage, clock, config: { documentCards: { enabled: true, amendments: true } },
    model: fingerprintKey ? { ...deps.model, async call() { return { items: [] }; } } : null,
    embedder: { ...deps.embedder, async embed(texts) {
      sent.push(...texts);
      return texts.map(() => Float32Array.of(1));
    } },
    contextReadCounter: { count }, contextReadFormat: formatAssembly,
  });
  assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages: [message(content)] }), { status: "accepted" });
  const captured = await service.runCapture(scope, selection);
  assert.equal(captured.status, "done", JSON.stringify(captured));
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
  const input = { ...readInput, raw: false };
  const maxTokens = 120;
  const result = await service.readContext(readSet, { ...input, budget: { maxTokens, maxItems: 1 } });
  assert.equal(result.assembly.items.length, 1);
  const [item] = result.assembly.items;
  assert.equal(item.ref.id, card.id);
  assert.ok(item.body.includes(detail));
  assert.ok(item.body.length < body.length);
  assert.equal(result.diagnostics.omitted.oversized, 0);
  assert.equal(result.diagnostics.omitted.items, 0);
  assert.ok(result.diagnostics.budget.used <= maxTokens);

  const largeBudget = await service.readContext(readSet, input);
  assert.equal(largeBudget.assembly.items[0].body, item.body);
  const read = await service.readCard(scope, card.id);
  assert.equal(read.status, "found");
  assert.equal(read.card.body, body);
});

test("Context Read with default Raw enabled packs the matching excerpt", async () => {
  const { card, service } = await captureGuide();
  const maxTokens = 120;
  const result = await service.readContext(readSet, { ...readInput, budget: { maxTokens, maxItems: 1 } });
  assert.equal(result.diagnostics.coverage.raw, "included");
  assert.equal(result.assembly.items.length, 1);
  const [item] = result.assembly.items;
  assert.equal(item.ref.id, card.id);
  assert.ok(item.body.includes(detail));
  assert.ok(item.body.length <= title.length + 1 + 1_500);
  assert.ok(result.diagnostics.budget.used <= maxTokens);
});

test("Context Read keeps a literal final sentence even when the query asks for the full card", async () => {
  const sentence = "Look for the FULL MOON above the gate.";
  const { card, service } = await captureGuide({ content: `${head}\n${firstLine.repeat(40)}\n${sentence}` });
  const readExcerpt = async query => {
    const { assembly } = await service.readContext(readSet, { ...readInput, query, raw: false });
    assert.equal(assembly.items.length, 1);
    assert.equal(assembly.items[0].ref.id, card.id);
    const excerpt = assembly.items[0].body.slice(card.title.length + 1);
    assert.ok(excerpt.length <= 1_500);
    return excerpt;
  };
  assert.equal(await readExcerpt("  full moon  "), sentence);

  const fallback = await readExcerpt("full seedlings");
  assert.ok(fallback.startsWith(`${title}\n${firstLine}`));
  assert.ok(!fallback.includes(sentence));
});

test("Context Read keeps the first literal match and ends on a code point boundary", async () => {
  const line = "First marker [garden]".padEnd(349, "x");
  const content = `${title}\n${firstLine.repeat(80)}\n${line}😀\nSecond marker [garden]\n${firstLine.repeat(50)}`;
  const { card, service } = await captureGuide({ content });
  const { assembly } = await service.readContext(readSet, { ...readInput, query: "marker [garden]", raw: false });
  assert.equal(assembly.items.length, 1);
  assert.equal(assembly.items[0].body, `${card.title}\n${line}`);
});

test("Context Read caps a literal match longer than the match window", async () => {
  const prefix = "Orchids ".repeat(43) + "reddd";
  const query = `${prefix}😀 are blooming.`;
  const { card, service } = await captureGuide({ content: `${head}\n${firstLine.repeat(40)}\n${query}` });
  const { assembly } = await service.readContext(readSet, { ...readInput, query, raw: false });
  assert.equal(assembly.items.length, 1);
  assert.equal(assembly.items[0].body, `${card.title}\n${prefix}`);
});

test("a literal match near the top fits a tight budget with Raw on and off", async () => {
  const filler = Array.from({ length: 140 }, (_, index) => `Row ${index} of the seed list.`).join("\n");
  const content = `${title}\n${detail}\n${filler}`.padEnd(5_102, "x");
  assert.ok(content.length > 4_000);
  const { card, service } = await captureGuide({ content });
  for (const raw of [true, false]) {
    const { assembly } = await service.readContext(readSet,
      { ...readInput, raw, budget: { maxTokens: 120, maxItems: 1 } });
    const item = assembly.items.find(entry => entry.ref?.id === card.id);
    assert.ok(item, `raw=${raw}`);
    assert.ok(item.body.includes(detail));
  }
});

test("Context Read keeps a linked memory outside the excerpt with Raw on and off", async () => {
  const query = "North plots are reserved";
  const sentence = "Reserved plots require a permit.";
  const { card, service, storage } = await captureGuide({ content: `${query}\n${firstLine.repeat(130)}\n${sentence}` });
  const saved = await service.save(scope, sentence, { kind: "mcp", client: null, sessionId: null }, "fact");
  assert.equal(saved.status, "saved");
  const { id, revision } = saved.item;
  const linked = await storage.uow.run(scope.owner, { pauseLock: true }, tx =>
    storage.documentCards.linkMemories(tx, scope, card.id, [{ id, revision }]));
  assert.deepEqual(linked, { status: "linked" });

  for (const raw of [true, false]) {
    const { assembly, diagnostics } = await service.readContext(readSet, { ...readInput, query, types: ["card", "memory"], raw });
    assert.equal(diagnostics.coverage.raw, raw ? "included" : "unavailable");
    const excerpt = assembly.items.find(item => item.ref?.id === card.id);
    assert.ok(excerpt, `expected the card with raw=${raw}`);
    assert.ok(excerpt.body.includes(query));
    assert.ok(!excerpt.body.includes(sentence));
    const memory = assembly.items.find(item => item.ref?.id === id);
    assert.ok(memory, `expected the linked memory with raw=${raw}`);
    assert.equal(memory.body, sentence);
  }
});

test("Context Read packs a visible amendment with the long card excerpt", async () => {
  const { card, service, storage } = await captureGuide();
  const amendment = {
    amendmentId: "moved", date: "2025-09-03", sentence: "Moonflowers now bloom beside the shed.",
    quote: "The moonflowers have moved to the shed.",
    sourceMessage: { client: selection.client, sessionId: "garden-update", messageId: "update" },
  };
  const { client, sessionId, messageId } = amendment.sourceMessage;
  const maxTokens = 150;
  const input = { ...readInput, raw: false, budget: { maxTokens, maxItems: 1 } };
  const bare = (await service.readContext(readSet, input)).assembly.items[0].body;
  assert.ok(bare.includes(detail));
  await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    const key = { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) };
    await storage.raw.archive(tx, key, [{ ...message(amendment.quote), id: messageId }]);
    await storage.documentCards.amend(tx, scope, card.id, amendment);
  });
  const result = await service.readContext(readSet, input);
  assert.equal(result.assembly.items.length, 1);
  const [item] = result.assembly.items;
  assert.equal(item.ref.id, card.id);
  assert.equal(item.body, [bare, "", `${amendment.date}: ${amendment.sentence}`,
    "These amendments are later changes and take precedence over the card text."].join("\n"));
  assert.deepEqual(item.sources, [{ index: 0, role: "user", date: amendment.date, excerpt: amendment.quote }]);
  assert.ok(result.diagnostics.budget.used <= maxTokens);
});

test("a late match on one long line keeps Context Read counter work bounded", async t => {
  const content = `${title} `.padEnd(19_863 - detail.length - 1, "Inspect the seedlings. ") + " " + detail;
  assert.equal(content.length, 19_863);
  let calls = 0, units = 0;
  const { card, service } = await captureGuide({ content, clock: assemblyClock(() => 0), count(text) {
    calls++;
    units += text.length;
    return fixtureCount(text);
  } });
  const maxTokens = 150;
  const result = await service.readContext(readSet, { ...readInput, raw: false, budget: { maxTokens, maxItems: 1 } });
  t.diagnostic(`Context Read counter measured ${calls} calls and ${units} UTF-16 units`);
  assert.equal(result.assembly.items.length, 1);
  const [item] = result.assembly.items;
  assert.equal(item.ref.id, card.id);
  assert.ok(item.body.includes(detail));
  assert.ok(result.diagnostics.budget.used <= maxTokens);
  assert.ok(calls <= 50);
  assert.ok(units <= 10_000);
});

test("forgetting a long card's tail sentence removes the card from reads and vector search", async () => {
  const { card, service, storage, read, model } = await captureGuide({ fingerprintKey: true });
  const source = { kind: "mcp", client: null, sessionId: null };
  const find = () => service.find(scope, readInput.query, { kinds: ["card"] });
  const vector = () => read(tx => storage.documentCardCandidates.vector(tx,
    { owner: scope.owner, namespaces: [scope.namespace] }, Float32Array.of(1), model, 10));
  assert.equal(card.body.length, 8_000);
  assert.deepEqual((await find()).cards.map(({ id }) => id), [card.id]);
  assert.deepEqual((await vector()).rows.map(({ ref }) => ref.id), [card.id]);
  assert.ok((await service.readContext(readSet, readInput)).assembly.items.some(item => item.ref?.id === card.id));
  const saved = await service.save(scope, detail, source, "fact");
  assert.equal(saved.status, "saved");
  assert.equal((await service.forget(scope, saved.item.id, source)).status, "forgotten");
  const found = await find();
  assert.equal(found.layers.card.status, "ok");
  assert.deepEqual(found.cards, []);
  assert.deepEqual(await service.readCard(scope, card.id), { status: "not_found" });
  const withRaw = await service.readContext(readSet, readInput);
  assert.ok(withRaw.assembly.items.every(item => item.ref?.type !== "card"));
  assert.deepEqual((await service.readContext(readSet, { ...readInput, raw: false })).assembly.items, []);
  assert.deepEqual((await vector()).rows, []);
});
