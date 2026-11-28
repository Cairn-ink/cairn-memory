import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { CoreError } from "../src/errors.mjs";
import { MODEL_INPUT_TOKENS, modelRequestText } from "../src/capture/request-size.mjs";
import { segmentText, SEGMENTER_VERSION } from "../src/capture/segments.mjs";
import { plainExtractionSpec } from "../src/extraction/extraction.mjs";
import { createMemoryService } from "../src/service/index.mjs";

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

const scope = { owner: "owner", namespace: null };
const readScope = { owner: scope.owner, namespaces: [scope.namespace] };
const session = { client: "client", sessionId: "source" };
const selection = { ...session, eventId: "event" };
const message = (content, id = "message", role = "user") => ({ id, role, content, occurredAtMs: 10 });
const fact = (content, sourceIndices = [0]) => ({ content, sourceIndices, kind: "fact", confidence: 0.9 });
const count = text => Math.ceil(text.length / 2);
const frame = ({ system, input, maxOutputTokens }) => modelRequestText(system, input, maxOutputTokens);
const shared = "The oak cabinet has two drawers.";
const facts = [
  ["The cellar has a red door.", "The spare latch is brass.", "The lantern hangs by the stairs.",
    "The clock chimes at noon.", "The blue bench faces east."],
  ["The garden shed has a slate roof.", "The iron gate opens inward.", "The cistern holds rainwater.",
    "The birch stands by the pond.", "The path bends past the arbor."],
];

function section(index, units) {
  const lead = `## Section ${index + 1}\n${[shared, ...facts[index]].join(" ")}\n`;
  return lead + "The plans describe the grounds. ".repeat(units).slice(0, units - lead.length - 1) + "\n";
}

function segmentedSource(units) {
  return message(section(0, units) + section(1, units));
}

function sectionOutput(request) {
  const [{ content }] = request.input.messages;
  const index = content.startsWith("## Section 1\n") ? 0 : 1;
  return { items: [fact(index === 0 ? shared : shared.toUpperCase()), ...facts[index].map(text => fact(text))] };
}

function fixture({ countTokens = count, call, cards = false, fallback = false, contextWindow = 128_000 } = {}) {
  const storage = createMemoryAdapter({ capabilities: { rawArchive: true, documentCards: cards } });
  const requests = [];
  const signals = [];
  const phases = [];
  const embedded = [];
  const service = createMemoryService({
    storage,
    model: { model: "fixture", contextWindow, countTokens,
      async call(stage, request, { signal }) {
        assert.equal(stage, "extract");
        requests.push(request);
        signals.push(signal);
        return call?.(request, requests.length - 1) ?? { items: [] };
      },
    },
    embedder: { model: "fixture", dimensions: 1,
      async embed(texts) {
        embedded.push(...texts);
        return texts.map(() => Float32Array.of(1));
      },
    },
    clock: {
      nowMs: () => 1000, monotonicMs: () => performance.now(),
      sha256Hex: text => createHash("sha256").update(text).digest("hex"),
      hmacHex() { assert.fail("Unexpected keyed hash"); },
    },
    tokens: { countTokens: count },
    gate: { async assertOpen(_owner, phase) { phases.push(phase); } },
    config: { documentCards: { enabled: cards }, rawCapture: { onModelFailure: fallback } },
  });
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  return {
    storage, service, requests, signals, phases, embedded, read,
    async capture(messages) {
      assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages }), { status: "accepted" });
      return service.runCapture(scope, selection);
    },
    async memories() {
      const { items } = await service.exportMemories(scope, { cursor: null, limit: 50 });
      return read(tx => storage.hydrate.hydrate(tx, readScope,
        items.map(({ id }) => ({ id, namespace: scope.namespace, type: "memory" })), "read"));
    },
    async raw() {
      return (await read(tx => storage.raw.listRaw(tx, readScope, { cursor: null, limit: 50 }))).items;
    },
    cards: () => read(tx => storage.documentCards.list(tx, scope)),
  };
}

test("the segmenter prefers headings, blank lines, line breaks and sentence ends in order", () => {
  assert.equal(SEGMENTER_VERSION, 1);
  for (const [content, maxTokens, first] of [
    ["Intro.\n## Heading\n\nSome text. Lots of detail.", 30, "Intro.\n"],
    ["Intro.\nTitle\n====\n\nSome text. Lots of detail.", 30, "Intro.\n"],
    ["Intro\r\n \r\nSentence. More details follow.", 24, "Intro\r\n \r\n"],
    ["Intro\nSentence. More details follow.", 20, "Intro\n"],
    ["Intro! More details follow.", 15, "Intro!"],
  ]) {
    const ranges = segmentText(content, { maxTokens, countTokens: text => text.length });
    let cursor = 0;
    const parts = ranges.map(({ start, end }) => {
      assert.equal(start, cursor);
      assert.ok(end > start && end - start <= maxTokens);
      cursor = end;
      return content.slice(start, end);
    });
    assert.equal(parts.join(""), content);
    assert.equal(parts[0], first);
  }
});

test("hard cuts cover a long paragraph without splitting surrogate pairs", () => {
  const content = "a🦉bc🦆d";
  const options = { maxTokens: 2, countTokens: text => text.length };
  const ranges = segmentText(content, options);
  assert.deepEqual(ranges, segmentText(content, options));
  assert.deepEqual(ranges.map(({ start, end }) => content.slice(start, end)), ["a", "🦉", "bc", "🦆", "d"]);
  assert.deepEqual(segmentText("", options), []);
  assert.throws(() => segmentText("🦉", { ...options, maxTokens: 1 }), { code: "context_budget_exceeded" });
});

test("a fitting capture sends the original request and item limit once", async () => {
  const contextWindow = 8192;
  const messages = Array.from({ length: 6 }, (_, index) => message(`Cabinet note ${index}.`, `message-${index}`));
  const f = fixture({ contextWindow });
  assert.equal((await f.capture(messages)).status, "done");
  const spec = plainExtractionSpec(messages);
  const maxOutputTokens = contextWindow - count(modelRequestText(spec.system, spec.input, 32_768)) - 1024;
  assert.equal(spec.schema.properties.items.maxItems, 6);
  assert.deepEqual(f.requests, [{ ...spec, schemaName: "extract_memories", maxOutputTokens }]);
  assert.deepEqual(f.phases, ["pre-send", "dispatch", "post-send"]);
});

test("a 12,000-unit source extracts concurrently from every segment and merges a repeated fact", async t => {
  const source = segmentedSource(6000);
  assert.equal(source.content.length, 12_000);
  const secondStarted = Promise.withResolvers();
  const f = fixture({ async call(request, index) {
    if (index === 0) await secondStarted.promise;
    else secondStarted.resolve();
    return sectionOutput(request);
  } });
  const result = await f.capture([source]);
  assert.equal(result.status, "done");
  assert.equal(result.code, undefined);
  assert.deepEqual(f.requests.map(({ input }) => input.messages), [0, 1].map(index =>
    [{ index: 0, role: source.role, content: section(index, 6000) }]));
  const tokens = f.requests.map(request => count(frame(request)));
  assert.ok(tokens.every(size => size <= MODEL_INPUT_TOKENS));
  t.diagnostic(`${f.requests.length} extract requests at ${tokens.join(", ")} tokens`);
  assert.deepEqual(f.requests.map(request => request.schema.properties.items.maxItems), [13, 13]);
  assert.equal(f.signals[0], f.signals[1]);
  assert.deepEqual(f.phases.slice(0, 3), ["pre-send", "dispatch", "post-send"]);
  const memories = await f.memories();
  assert.deepEqual(memories.map(({ memory }) => memory.text).sort(), [shared, ...facts.flat()].sort());
  for (const { receipts } of memories) {
    assert.deepEqual(receipts, [{ ...session, messageId: source.id, role: source.role, occurredAtMs: source.occurredAtMs }]);
  }
  assert.equal(f.embedded.length, memories.length);
  assert.deepEqual((await f.raw()).map(({ content }) => content), [source.content]);
});

test("oversized batches pack whole messages and union original source positions across requests", async () => {
  const messages = Array.from({ length: 4 }, (_, index) =>
    message(`${index} ${"x".repeat(2998)}`, `message-${index}`, index === 1 ? "assistant" : "user"));
  const f = fixture({ call: (_request, index) => ({ items: [index === 0 ? fact(shared, [1, 0]) : fact(shared.toUpperCase())] }) });
  assert.equal((await f.capture(messages)).status, "done");
  assert.deepEqual(f.requests.map(({ input }) => input.messages), [messages.slice(0, 3), messages.slice(3)].map(batch =>
    batch.map(({ role, content }, index) => ({ role, content, index }))));
  assert.ok(f.requests.every(request => count(frame(request)) <= MODEL_INPUT_TOKENS));
  assert.deepEqual(f.embedded, [shared.toLowerCase()]);
  const [saved] = await f.memories();
  assert.equal(saved.memory.text, shared);
  assert.deepEqual(saved.receipts.map(({ messageId }) => messageId).sort(), ["message-0", "message-1", "message-3"]);
});

test("a failing segment has the same Raw-only outcome as a single failing request", async () => {
  const fail = () => { throw new CoreError("provider_error"); };
  const short = fixture({ fallback: true, call: fail });
  const single = await short.capture([message("The cellar has a red door.")]);
  const long = fixture({ fallback: true, call: (_request, index) => index === 0 ? { items: [fact(shared)] } : fail() });
  const source = segmentedSource(6000);
  const segmented = await long.capture([source]);
  assert.equal(short.requests.length, 1);
  assert.equal(long.requests.length, 2);
  assert.equal(single.status, "done");
  assert.equal(single.code, "extraction_failed");
  assert.deepEqual(segmented, single);
  assert.deepEqual(segmented.result.memories, []);
  assert.deepEqual(long.embedded, []);
  assert.deepEqual(await long.memories(), []);
  assert.deepEqual((await long.raw()).map(({ content }) => content), [source.content]);
});

test("a candidate in any segment must cite a source local to its request", async () => {
  const f = fixture({ fallback: true, call: (_request, index) => ({ items: [fact(shared, [index])] }) });
  const result = await f.capture([segmentedSource(6000)]);
  assert.equal(f.requests.length, 2);
  assert.equal(result.status, "done");
  assert.equal(result.code, "invalid_model_output");
  assert.deepEqual(result.result.memories, []);
  assert.deepEqual(f.embedded, []);
});

test("a plan over twelve requests falls back to today's single request", async () => {
  const messages = Array.from({ length: 13 }, (_, index) => message(`Note ${index}.`, `message-${index}`));
  const f = fixture({ countTokens: text => 4500 * JSON.parse(text).input.messages.length,
    call: () => ({ items: [] }) });
  const result = await f.capture(messages);
  assert.equal(result.status, "done");
  assert.equal(f.requests.length, 1);
  const { system, input, schema } = plainExtractionSpec(messages);
  assert.deepEqual({ system: f.requests[0].system, input: f.requests[0].input, schema: f.requests[0].schema },
    { system, input, schema });
  assert.deepEqual((await f.raw()).map(({ messageId }) => messageId).sort(), messages.map(({ id }) => id).sort());
});

async function captureWithCard() {
  const source = segmentedSource(1800);
  const f = fixture({ cards: true,
    countTokens: text => count(text) + JSON.parse(text).input.messages.reduce((units, item) => units + item.content.length, 0),
    call: (_request, index) => ({ items: [fact(facts[index][0])] }),
  });
  const result = await f.capture([source]);
  assert.equal(result.status, "done");
  assert.equal(f.requests.length, 2);
  const memories = await f.memories();
  assert.deepEqual(memories.map(({ memory }) => memory.text).sort(), facts.map(sectionFacts => sectionFacts[0]).sort());
  const cards = await f.cards();
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal((await f.service.readCard(scope, card.id)).status, "found");
  assert.equal(card.body, source.content);
  assert.deepEqual(card.sourceMemories.map(({ id }) => id).sort(), memories.map(({ memory }) => memory.id).sort());
  assert.deepEqual((await f.raw()).map(({ content }) => content), [source.content]);
  return { f, card };
}

test("a document card contains the whole source and links memories from every segment", captureWithCard);

for (const erase of [true, false]) {
  test(`${erase ? "Forgetting" : "Suppressing"} the source conversation removes its segment memories and card from reads`, async () => {
    const { f, card } = await captureWithCard();
    const { storage } = f;
    await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
      await storage.suppressions.writeFact(tx,
        { ...scope, kind: "session", session, origin: "forget", actionId: "source-withheld" }, "a".repeat(64));
      if (erase) {
        assert.equal((await storage.raw.eraseSessions(tx, scope, [session])).rawDeleted, 1);
      }
    });
    assert.deepEqual(await f.raw(), []);
    assert.deepEqual(await f.memories(), []);
    assert.deepEqual(await f.service.readCard(scope, card.id), { status: "not_found" });
  });
}
