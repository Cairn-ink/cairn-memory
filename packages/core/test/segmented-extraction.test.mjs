import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { CoreError } from "../src/errors.mjs";
import { MODEL_INPUT_TOKENS, modelRequestText } from "../src/capture/request-size.mjs";
import { segmentText, SEGMENTER_VERSION } from "../src/capture/segments.mjs";
import { plainExtractionSpec } from "../src/extraction/extraction.mjs";
import { receiptExcerpt } from "../src/privacy/text.mjs";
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

function fixture({ countTokens = count, fits, call, embed, cards = false, ledger = false, fallback = false,
  contextWindow = 128_000, monotonicMs = () => performance.now(), extractMs, assertOpen } = {}) {
  const adapter = createMemoryAdapter({ capabilities: {
    rawArchive: true, documentCards: cards, contextRead: ledger, inspect: ledger,
  } });
  const rows = [];
  const storage = ledger ? {
    ...adapter,
    capabilities: { ...adapter.capabilities, quantityLedger: true },
    quantityLedger: {
      async listForMemory(_tx, _scope, id) { return rows.filter(row => row.memoryId === id); },
      async put(_tx, _scope, written) { rows.push(...written); return { inserted: written.length }; },
    },
  } : adapter;
  const requests = [];
  const signals = [];
  const phases = [];
  const embedded = [];
  const service = createMemoryService({
    storage,
    model: { model: "fixture", contextWindow, countTokens, fits,
      async call(stage, request, { signal }) {
        assert.equal(stage, "extract");
        requests.push(request);
        signals.push(signal);
        return call?.(request, requests.length - 1) ?? { items: [] };
      },
    },
    embedder: { model: "fixture", dimensions: 1,
      async embed(texts, { signal }) {
        embedded.push(...texts);
        return embed ? embed(texts, signal) : texts.map(() => Float32Array.of(1));
      },
    },
    clock: {
      nowMs: () => 1000, monotonicMs,
      sha256Hex: text => createHash("sha256").update(text).digest("hex"),
      hmacHex() { assert.fail("Unexpected keyed hash"); },
    },
    tokens: { countTokens: count },
    gate: { async assertOpen(owner, phase) { phases.push(phase); await assertOpen?.(owner, phase); } },
    config: { documentCards: { enabled: cards }, quantityLedger: { enabled: ledger },
      rawCapture: { onModelFailure: fallback }, ...(extractMs === undefined ? {} : { deadlines: { extract: extractMs } }) },
  });
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  return {
    storage, service, requests, signals, phases, embedded, read,
    async capture(messages, { eventId = selection.eventId, signal } = {}) {
      const event = { ...selection, eventId };
      assert.deepEqual(await service.enqueueCapture(scope, { ...event, messages }), { status: "accepted" });
      return service.runCapture(scope, event, { signal });
    },
    async memories() {
      const refs = [];
      let cursor = null;
      do {
        const page = await service.exportMemories(scope, { cursor, limit: 50 });
        refs.push(...page.items.map(({ id }) => ({ id, namespace: scope.namespace, type: "memory" })));
        cursor = page.nextCursor;
      } while (cursor !== null);
      return read(tx => storage.hydrate.hydrate(tx, readScope, refs, "read"));
    },
    async raw() {
      return (await read(tx => storage.raw.listRaw(tx, readScope, { cursor: null, limit: 50 }))).items;
    },
    cards: () => read(tx => storage.documentCards.list(tx, scope)),
    quantities: () => rows,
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
    const ranges = segmentText(content, text => text.length <= maxTokens);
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
  const fits = text => text.length <= 2;
  const ranges = segmentText(content, fits);
  assert.deepEqual(ranges, segmentText(content, fits));
  assert.deepEqual(ranges.map(({ start, end }) => content.slice(start, end)), ["a", "🦉", "bc", "🦆", "d"]);
  assert.deepEqual(segmentText("", fits), []);
  assert.throws(() => segmentText("🦉", text => text.length <= 1), { code: "context_budget_exceeded" });
});

test("a fitting capture sends the original request and item limit once", async () => {
  const contextWindow = 8192;
  const messages = Array.from({ length: 6 }, (_, index) => message(`Cabinet note ${index}.`, `message-${index}`));
  const f = fixture({ contextWindow, fits: () => assert.fail("The fast path uses the original token check") });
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
    [{ index: 0, role: source.role, content: section(index, 6000), document: true }]));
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

test("packed requests reserve framing and merge equal source sets regardless of index order", async () => {
  const messages = Array.from({ length: 4 }, (_, index) =>
    message(`${index} ${"x".repeat(2998)}`, `message-${index}`, index === 1 ? "assistant" : "user"));
  const f = fixture({ call: (_request, index) => ({ items: index === 0
    ? [fact(shared, [1, 0]), fact(shared.toUpperCase(), [0, 1])]
    : [fact(shared.toUpperCase())] }) });
  assert.equal((await f.capture(messages)).status, "done");
  assert.deepEqual(f.requests.map(({ input }) => input.messages), [messages.slice(0, 2), messages.slice(2)].map(batch =>
    batch.map(({ role, content }, index) => ({ role, content, index, ...(role === "user" && { document: true }) }))));
  assert.ok(f.requests.every(request => count(frame(request)) <= MODEL_INPUT_TOKENS - 1024));
  assert.deepEqual(f.embedded, [shared.toLowerCase(), shared.toLowerCase()]);
  const [saved] = await f.memories();
  assert.equal(saved.memory.text, shared);
  assert.deepEqual(saved.receipts.map(({ messageId }) => messageId).sort(), ["message-0", "message-1", "message-2"]);
});

test("packing and splitting honor the provider's stricter check on the complete request", async () => {
  const source = segmentedSource(3200);
  const notes = ["A", "B"].map(id => message(id.repeat(2000), id));
  const rejected = [];
  function fits(stage, request) {
    assert.equal(stage, "extract");
    assert.equal(request.schemaName, "extract_memories");
    const lengths = request.input.messages.map(({ content }) => content.length);
    const accepted = lengths.reduce((total, length) => total + length, 0) <= 3600;
    if (!accepted) rejected.push(lengths);
    return accepted;
  }
  const f = fixture({ countTokens: text => count(text) - 560, fits, call(request) {
    if (!fits("extract", request)) throw new CoreError("context_budget_exceeded");
    return { items: [] };
  } });
  assert.equal((await f.capture([source, ...notes])).status, "done");
  assert.deepEqual(f.requests.map(({ input }) => input.messages.map(({ content }) => content)),
    [[section(0, 3200)], [section(1, 3200)], [notes[0].content], [notes[1].content]]);
  assert.ok(rejected.some(lengths => lengths.length === 1 && lengths[0] === 6400));
  assert.ok(rejected.some(lengths => lengths.length === 2 && lengths.every(length => length === 2000)));
});

const coffee = (extras = {}) => ({ item: 0, kind: "record", measure: "spend", value: 8, unit: "USD",
  category: "coffee", group: "food", period: "none", comparator: "none", ...extras });
const books = coffee({ measure: "count", unit: "books", category: "books", group: "shopping" });

for (const { name, sources, quantities, expected } of [
  {
    name: "an assistant estimate cannot borrow the user's receipt for eight books",
    sources: [message("A coffee might cost $8.", "estimate", "assistant"), message("I bought eight books.", "books")],
    quantities: [coffee(), books],
    expected: [["books", "count", "books", 8]],
  },
  {
    name: "two separate $8 purchases both retain their own receipts",
    sources: [message("I paid $8 for coffee in the morning.", "morning"), message("I paid $8 for coffee after lunch.", "lunch")],
    quantities: [coffee(), coffee()],
    expected: [["lunch", "spend", "USD", 8], ["morning", "spend", "USD", 8]],
  },
]) {
  test(name, async () => {
    const messages = sources.map(source => ({ ...source, content: source.content + " x".repeat(2000) }));
    const options = {
      ledger: true,
      call({ input: { messages: [source] } }) {
        const index = messages.findIndex(({ content }) => source.content === content);
        assert.ok(index >= 0);
        const content = "The purchase was logged.";
        return { items: [fact(index === 0 ? content : content.toUpperCase())], quantities: [quantities[index]] };
      },
    };
    const separate = fixture(options);
    for (const source of messages) {
      assert.equal((await separate.capture([source], { eventId: source.id })).status, "done");
    }
    assert.deepEqual(separate.requests.map(({ input }) => input.messages.length), [1, 1]);
    const packed = fixture(options);
    assert.equal((await packed.capture(messages)).status, "done");
    assert.deepEqual(packed.requests.map(({ input }) => input.messages.length), [1, 1]);
    async function ledgerResult(f) {
      const [saved] = await f.memories();
      const ids = await f.read(tx => f.storage.capture.retainedReceiptIds(tx, scope, saved.memory.id,
        messages.map(({ id: messageId, content, role, occurredAtMs }) =>
          ({ ...session, messageId, role, occurredAtMs, excerpt: receiptExcerpt(content) }))));
      const receipts = new Map(ids.map((id, index) => [id, messages[index].id]));
      return f.quantities().map(({ receiptId, measure, unit, value }) =>
        [receipts.get(receiptId), measure, unit, value]).sort();
    }
    const singleRequestRows = await ledgerResult(separate);
    assert.deepEqual(singleRequestRows, expected);
    assert.deepEqual(await ledgerResult(packed), singleRequestRows);
  });
}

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

for (const cancel of [false, true]) {
  test(`a later extract call does not start after ${cancel ? "cancellation" : "the deadline"}`, async () => {
    const controller = new AbortController();
    let time = 0;
    const f = fixture({ extractMs: 30, monotonicMs: () => time, call() {
      if (cancel) controller.abort();
      else time = 40;
      return { items: [fact(shared)] };
    } });
    const result = await f.capture([segmentedSource(6000)], { signal: controller.signal });
    assert.deepEqual(result, { status: "failed", code: cancel ? "model_cancelled" : "model_timeout" });
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.embedded, []);
    assert.deepEqual(await f.memories(), []);
  });
}

function bulkCapture({ failSecondChunk = false, assertOpen } = {}) {
  const messages = Array.from({ length: 3 }, (_, index) => ({ ...segmentedSource(6000), id: `source-${index}` }));
  const texts = Array.from({ length: 75 }, (_, index) => `目錄項目 ${index} ${"資料".repeat(240)}。`);
  const batches = [];
  let active = 0;
  let offset = 0;
  const f = fixture({ fallback: failSecondChunk, assertOpen: (owner, phase) => assertOpen?.(owner, phase, batches),
    call(_request, index) {
    const start = index < 3 ? index * 13 : 39 + (index - 3) * 12;
    return { items: texts.slice(start, start + (index < 3 ? 13 : 12)).map(text => fact(text)) };
  }, async embed(batch, signal) {
    assert.equal(active++, 0, "Only one embedding call may be in flight");
    const sizes = batch.map(text => Buffer.byteLength(text) + 16);
    if (batch.length > 64 || sizes.some(bytes => bytes > 8192) || sizes.reduce((sum, bytes) => sum + bytes, 0) > 300_000) {
      throw new CoreError("context_item_too_large");
    }
    batches.push({ texts: batch, signal });
    await Promise.resolve();
    active--;
    if (failSecondChunk && batches.length === 2) throw new CoreError("embedding_failed");
    return batch.map(() => Float32Array.of(++offset));
  } });
  return { f, texts, batches, capture: () => f.capture(messages) };
}

test("75 candidates embed in sequential bounded chunks and keep their vector order", async () => {
  const { f, texts, batches, capture } = bulkCapture();
  assert.equal((await capture()).status, "done");
  assert.equal(f.requests.length, 6);
  assert.deepEqual(batches.map(batch => batch.texts.length), [32, 32, 11]);
  assert.deepEqual(batches.flatMap(batch => batch.texts), texts);
  assert.ok(batches.every(({ signal }) => signal === batches[0].signal));
  const memories = new Map((await f.memories()).map(({ memory }) => [memory.text, memory.embedding.vector[0]]));
  assert.deepEqual(texts.map(text => memories.get(text)), texts.map((_, index) => index + 1));
});

test("an embedding failure in a later chunk leaves only the configured Raw fallback", async () => {
  const { f, batches, capture } = bulkCapture({ failSecondChunk: true });
  const result = await capture();
  assert.equal(result.status, "done");
  assert.equal(result.code, "embedding_failed");
  assert.deepEqual(batches.map(batch => batch.texts.length), [32, 32]);
  assert.deepEqual(result.result.memories, []);
  assert.deepEqual(await f.memories(), []);
  assert.equal((await f.raw()).length, 3);
});

test("the dispatch gate is checked before every embedding batch", async () => {
  const { f, batches, capture } = bulkCapture({ assertOpen(_owner, phase, sent) {
    if (phase === "dispatch" && sent.length === 1) throw new CoreError("capture_paused");
  } });
  const result = await capture();
  assert.notEqual(result.status, "done");
  assert.deepEqual(batches.map(batch => batch.texts.length), [32]);
  assert.deepEqual(await f.memories(), []);
});

test("a throwing provider fit check counts as a rejection", async () => {
  const source = segmentedSource(3200);
  const notes = ["A", "B"].map(id => message(id.repeat(2000), id));
  const fits = (_stage, request) => {
    const total = request.input.messages.reduce((sum, { content }) => sum + content.length, 0);
    if (total > 3600) throw new Error("provider check failed");
    return true;
  };
  const f = fixture({ fits, call: () => ({ items: [] }) });
  assert.equal((await f.capture([source, ...notes])).status, "done");
  assert.deepEqual(f.requests.map(({ input }) => input.messages.map(({ content }) => content)),
    [[section(0, 3200)], [section(1, 3200)], [notes[0].content], [notes[1].content]]);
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
