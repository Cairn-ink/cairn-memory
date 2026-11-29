import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { CoreError } from "@cairn-ink/core";
import { documentCardEmbeddingText, documentCardSearchText } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

// Core tests run independently of sibling package installs.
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
let createMemoryAdapter, assemblyClock;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
  ({ assemblyClock } = await import("../../conformance/src/context-assembly-cases.mjs"));
} finally {
  resolver.deregister();
}

const limit = 8_176;
const bytes = text => Buffer.byteLength(text, "utf8");
const han = "園";
const hanParagraph = (han.repeat(39) + "。").repeat(112) + han.repeat(20);
const atCap = { title: "題", body: han.repeat(2_723) + "ab" };

test("a long Han paragraph ends at a sentence within the byte limit", () => {
  const card = { title: null, body: hanParagraph };
  const text = documentCardEmbeddingText(card);
  assert.ok(documentCardSearchText(card).startsWith(text));
  assert.ok(bytes(text) <= limit);
  assert.ok(text.endsWith("。"));
});

test("a long Han paragraph without breaks uses the available byte budget", () => {
  const text = documentCardEmbeddingText({ title: null, body: han.repeat(4_500) });
  assert.ok(bytes(text) <= limit);
  assert.ok(bytes(text) >= limit - 3);
});

test("a Han body under the unit limit is cut when it exceeds the byte limit", () => {
  const text = documentCardEmbeddingText({ title: null, body: han.repeat(3_000) });
  assert.ok(bytes(text) <= limit);
});

test("the byte budget includes a 200-unit Han title and its separator", () => {
  const title = "題".repeat(200);
  const text = documentCardEmbeddingText({ title, body: han.repeat(4_500) });
  assert.ok(text.startsWith(title + "\n\n"));
  assert.ok(bytes(text) <= limit);
});

test("the byte cut keeps emoji surrogate pairs intact", () => {
  const text = documentCardEmbeddingText({ title: "題".repeat(197), body: "😀".repeat(2_500) });
  assert.ok(bytes(text) <= limit);
  assert.ok(text.isWellFormed());
  assert.ok(bytes(text) >= limit - 3);
});

test("byte-bounded heads prefer paragraph breaks, then line breaks, past the new midpoint", () => {
  const prefix = han.repeat(1_500);
  const tail = han.repeat(20) + "。" + han.repeat(3_000);
  assert.equal(documentCardEmbeddingText({ title: null, body: `${prefix}\n\n${han}\n${tail}` }), prefix);
  assert.equal(documentCardEmbeddingText({ title: null, body: `${prefix}\n${tail}` }), prefix);
});

test("text exactly at the byte cap is returned unchanged", () => {
  const search = documentCardSearchText(atCap);
  assert.equal(bytes(search), limit);
  assert.equal(documentCardEmbeddingText(atCap), search);
});

test("text one byte over the cap loses one byte", () => {
  const card = { ...atCap, body: atCap.body + "c" };
  assert.equal(bytes(documentCardSearchText(card)), limit + 1);
  assert.equal(documentCardEmbeddingText(card), documentCardSearchText(atCap));
});

function baseEmbeddingText({ title, body }) {
  if (body.length <= 4_000) return documentCardSearchText({ title, body });
  const head = body.slice(0, 4_000);
  const midpoint = 4_000 / 2;
  let end = head.lastIndexOf("\n\n");
  if (end <= midpoint) end = head.lastIndexOf("\n");
  if (end <= midpoint) {
    for (const match of head.matchAll(/[。！？!?]|\.(?=\s)/gu)) end = match.index + match[0].length;
  }
  const prefix = end > midpoint ? head.slice(0, end) : head.replace(/[\uD800-\uDBFF]$/u, "");
  return documentCardSearchText({ title, body: prefix });
}

test("texts already within the byte limit match the previous algorithm", () => {
  const prefix = "a".repeat(2_500);
  const tail = "z".repeat(4_000);
  const fixtures = {
    short: "Two lines.\n\nSecond paragraph.",
    "4,000 units": prefix + "\n\n" + "z".repeat(1_498),
    "8,000 units with paragraphs": prefix + "\n\n" + "b".repeat(1_498) + tail,
    line: "\n\n" + prefix + "\nLater! " + tail,
    sentence: prefix + ". " + tail,
    "hard cut": prefix + tail,
    "code point": "a".repeat(3_999) + "😀" + tail,
  };
  for (const [name, body] of Object.entries(fixtures)) {
    const card = { title: "Garden guide", body };
    assert.equal(documentCardEmbeddingText(card), baseEmbeddingText(card), name);
  }
});

const selection = { client: "fixture", sessionId: "garden", eventId: "save" };
const readScope = { owner: scope.owner, namespaces: [scope.namespace] };
const memory = "Moonflowers bloom beside the gate.";
const guide = "Remember this garden guide. " + (memory + " ").repeat(50).trimEnd();
const secondGuide = "Remember this planting guide. " + "Bluebells grow beside the path. ".repeat(60).trimEnd();

async function captureGuides(contents, checkBatch, items = []) {
  const storage = createMemoryAdapter({
    capabilities: { documentCards: true, rawArchive: true }, documentCardSearch: true,
  });
  const { deps } = serviceFake({ writes: true, capture: true, hasKey: false });
  const sent = [];
  const service = createMemoryService({
    ...deps, storage, clock: assemblyClock(), config: { documentCards: { enabled: true } },
    model: { ...deps.model, async call() { return { items }; } },
    embedder: { ...deps.embedder, async embed(texts) {
      sent.push(texts);
      checkBatch(texts);
      return texts.map(() => Float32Array.of(1));
    } },
  });
  const messages = contents.map((content, index) => ({ id: `guide-${index}`, role: "user", content, occurredAtMs: 100 }));
  assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages }), { status: "accepted" });
  const captured = await service.runCapture(scope, selection);
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  return {
    captured, sent, service, messages,
    cards: () => read(tx => storage.documentCards.list(tx, scope)),
    vector: () => read(tx => storage.documentCardCandidates.vector(tx, readScope, Float32Array.of(1), deps.embedder.model, 10)),
    lexical: query => read(tx => storage.documentCardCandidates.lexical(tx, readScope, query, 10, {})),
    raw: () => read(tx => storage.raw.listRaw(tx, readScope, { cursor: null, limit: 10 })),
    memories: ids => read(tx => storage.hydrate.hydrate(tx, readScope,
      ids.map(id => ({ id, namespace: scope.namespace, type: "memory" })), "read")),
  };
}

test("capture embeds a long Han card within the local provider limits and stores its full body", async () => {
  const f = await captureGuides([hanParagraph], texts => {
    const sizes = texts.map(text => bytes(text) + 16);
    if (!sizes.length || sizes.length > 64 || sizes.some(size => size > 8_192) ||
        sizes.reduce((total, size) => total + size, 0) > 300_000) {
      throw new CoreError("context_item_too_large");
    }
  });
  assert.equal(f.captured.status, "done", JSON.stringify(f.captured));
  const cards = await f.cards();
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].length, 1);
  assert.ok(bytes(f.sent[0][0]) <= limit);
  const vector = await f.vector();
  assert.deepEqual(vector.rows.map(({ ref }) => ref.id), [card.id]);
  assert.deepEqual(vector.coverage, { eligible: 1, embedded: 1, complete: true });
  const read = await f.service.readCard(scope, card.id);
  assert.equal(read.status, "found");
  assert.equal(read.card.body, hanParagraph);
});

function rejectCardBatch(code) {
  return texts => {
    if (texts.some(text => text.includes("\n\n"))) throw new CoreError(code);
  };
}

test("a rejected card batch leaves cards searchable by text and still writes Raw and memories", async () => {
  const items = [{ kind: "fact", content: memory, confidence: 0.9, sourceIndices: [0] }];
  const f = await captureGuides([guide, secondGuide], rejectCardBatch("context_item_too_large"), items);
  assert.equal(f.captured.status, "done", JSON.stringify(f.captured));
  assert.deepEqual(f.sent.map(texts => texts.length), [1, 2]);
  const cards = await f.cards();
  assert.equal(cards.length, 2);
  const vector = await f.vector();
  assert.deepEqual(vector.rows, []);
  assert.deepEqual(vector.coverage, { eligible: 2, embedded: 0, complete: false });
  for (const [query, body] of [["Moonflowers", guide], ["Bluebells", secondGuide]]) {
    const card = cards.find(card => card.body === body);
    assert.ok(card);
    assert.deepEqual((await f.lexical(query)).rows.map(({ ref }) => ref.id), [card.id]);
    const read = await f.service.readCard(scope, card.id);
    assert.equal(read.status, "found");
    assert.equal(read.card.body, body);
  }
  const raw = (await f.raw()).items.map(({ messageId, content }) => [messageId, content]);
  assert.deepEqual(raw.sort(), f.messages.map(({ id, content }) => [id, content]).sort());
  const memories = await f.memories(f.captured.result.memories.map(({ id }) => id));
  assert.deepEqual(memories.map(({ memory }) => memory.text), [memory]);
});

test("an embedding_failed rejection still fails capture", async () => {
  const f = await captureGuides([guide], rejectCardBatch("embedding_failed"));
  assert.deepEqual(f.captured, { status: "failed", code: "embedding_failed" });
  assert.deepEqual(await f.cards(), []);
  assert.deepEqual((await f.raw()).items, []);
});
