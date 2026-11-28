import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { documentCardSearchText } from "../src/routing/index.mjs";
import { createMemoryService } from "../src/service/index.mjs";

// Core tests run independently of the sibling adapter's dependency install.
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
const session = { client: "client", sessionId: "session" };
const selection = { ...session, eventId: "event" };
const message = (id, content) => ({ id, content, role: "user", occurredAtMs: 1000 });
const facts = ["The garden gate opens inward.", "The path bends past the pond."];
const lead = ["Garden notes", "", ...facts].join("\n") + " ";
const plain = message("note", lead + "The garden slopes west. ".repeat(34).slice(0, 800 - lead.length - 1) + ".");
const forgetSource = { kind: "web", client: null, sessionId: null };

function fixture({ supported = true, enabled = true, rawFallback = false } = {}) {
  const storage = createMemoryAdapter({ capabilities: { rawArchive: true, documentCards: supported } });
  const calls = { claims: 0, extracts: 0, embedded: [], puts: 0 };
  const claim = storage.capture.claim;
  storage.capture.claim = (...args) => {
    calls.claims++;
    return claim(...args);
  };
  if (storage.documentCards) {
    const put = storage.documentCards.put;
    storage.documentCards.put = (...args) => {
      calls.puts++;
      return put(...args);
    };
  }
  const countTokens = text => Math.ceil(text.length / 2);
  const service = createMemoryService({
    storage,
    config: { documentCards: { enabled }, rawCapture: { onModelFailure: rawFallback } },
    model: { model: "fixture", contextWindow: 32_768, countTokens,
      async call(stage, request) {
        assert.equal(stage, "extract");
        calls.extracts++;
        const items = request.input.messages.flatMap(({ index, content }) =>
          facts.filter(fact => content.includes(fact)).map(content => ({
            content, sourceIndices: [index], kind: "fact", confidence: 0.9,
          })));
        return { items };
      },
    },
    embedder: { model: "fixture", dimensions: 1,
      async embed(texts) {
        calls.embedded.push(...texts);
        const inputs = rawFallback ? texts.slice(0, -1) : texts;
        return inputs.map(() => Float32Array.of(1));
      },
    },
    clock: {
      nowMs: () => 1000, monotonicMs: () => performance.now(),
      sha256Hex: text => createHash("sha256").update(text).digest("hex"),
      hmacHex() { assert.fail("Unexpected keyed hash"); },
    },
    tokens: { countTokens },
    gate: { async assertOpen() {} },
  });
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  return {
    calls, service,
    async enqueue(messages = [plain], event = selection) {
      assert.deepEqual(await service.enqueueCapture(scope, { ...event, messages }), { status: "accepted" });
    },
    run: (options, event = selection) => service.runCapture(scope, event, options),
    hideCard: messageId => storage.uow.run(scope.owner, { pauseLock: true }, tx =>
      storage.documentCards.hideWhere(tx, scope, { sourceMessage: { ...session, messageId } }, "forget")),
    cards: () => read(tx => storage.documentCards.list(tx, scope)),
    raw: () => read(tx => storage.raw.listRaw(tx, readScope, { cursor: null, limit: 10 })),
    memories: ids => read(tx => storage.hydrate.hydrate(tx, readScope,
      ids.map(id => ({ id, namespace: scope.namespace, type: "memory" })), "read")),
  };
}

test("an explicit document capture stores the whole message and returns its linked card", async () => {
  const f = fixture();
  assert.equal(plain.content.length, 800);
  await f.enqueue();
  const { status, result } = await f.run({ document: true });
  assert.equal(status, "done");
  assert.deepEqual((await f.raw()).items.map(({ messageId, content }) => [messageId, content]), [[plain.id, plain.content]]);
  const cards = await f.cards();
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.deepEqual(result.cards, [{ id: card.id, status: "inserted" }]);
  assert.equal(card.body, plain.content);
  assert.deepEqual(card.sourceMessage, { ...session, messageId: plain.id });
  const memories = await f.memories(result.memories.map(({ id }) => id));
  assert.deepEqual(memories.map(({ memory }) => memory.text).sort(), [...facts].sort());
  for (const { receipts } of memories) {
    assert.deepEqual(receipts, [{ ...session, messageId: plain.id, role: plain.role, occurredAtMs: plain.occurredAtMs }]);
  }
  assert.deepEqual(card.sourceMemories.map(({ id }) => id).sort(), result.memories.map(({ id }) => id).sort());
  assert.deepEqual(await f.run({ document: true }), { status: "duplicate" });
  assert.equal(Object.hasOwn((await f.run()).result, "cards"), false);
  assert.equal(f.calls.puts, 1);
});

test("omitting document keeps plain captures unrouted and omits the cards key", async () => {
  const f = fixture();
  await f.enqueue();
  const { status, result } = await f.run();
  assert.equal(status, "done");
  assert.equal(Object.hasOwn(result, "cards"), false);
  assert.deepEqual(await f.cards(), []);
  assert.equal(f.calls.puts, 0);
});

test("an explicit document capture embeds short cards and reports every put in message order", async () => {
  const f = fixture();
  const messages = Array.from({ length: 5 }, (_, index) => message(`note-${index}`, `Garden note ${index}.`));
  await f.enqueue(messages);
  const { status, result } = await f.run({ document: true });
  assert.equal(status, "done");
  const cards = new Map((await f.cards()).map(card => [card.sourceMessage.messageId, card]));
  const ordered = messages.map(({ id }) => cards.get(id));
  assert.deepEqual(f.calls.embedded, ordered.map(documentCardSearchText));
  assert.deepEqual(result.cards, ordered.map(({ id }) => ({ id, status: "inserted" })));
});

test("an explicit document recapture omits a tombstoned put and reports a card it keeps", async () => {
  const f = fixture();
  const messages = [message("first", "The lawn slopes west."), message("second", "The wall faces east.")];
  await f.enqueue(messages);
  const { status, result } = await f.run({ document: true });
  assert.equal(status, "done");
  assert.deepEqual(result.cards.map(({ status }) => status), ["inserted", "inserted"]);
  const [hidden, kept] = result.cards;
  assert.deepEqual(await f.hideCard(messages[0].id), { hidden: 1 });

  const event = { ...selection, eventId: "recapture" };
  await f.enqueue(messages, event);
  const second = await f.run({ document: true }, event);
  assert.equal(second.status, "done");
  assert.equal(f.calls.puts, 4);
  assert.deepEqual(second.result.cards, [{ id: kept.id, status: "unchanged" }]);
  assert.deepEqual(await f.service.readCard(scope, hidden.id), { status: "not_found" });
  assert.equal((await f.service.readCard(scope, kept.id)).status, "found");
});

test("an explicit document capture withholds a card containing a forgotten sentence", async () => {
  const f = fixture();
  const saved = await f.service.save(scope, facts[0], forgetSource);
  assert.equal(saved.status, "saved");
  assert.equal((await f.service.forget(scope, saved.item.id, forgetSource)).status, "forgotten");
  f.calls.embedded.length = 0;
  await f.enqueue();
  const { status, result } = await f.run({ document: true });
  assert.equal(status, "done");
  assert.deepEqual(result.cards, []);
  assert.deepEqual(await f.cards(), []);
  assert.equal(f.calls.puts, 0);
  assert.ok(f.calls.embedded.every(text => !text.toLowerCase().includes(facts[0].toLowerCase())));
});

test("a Raw fallback omits card puts from the rolled-back finish", async () => {
  const f = fixture({ rawFallback: true });
  const messages = [message("first", "The lawn slopes west."), message("second", "The wall faces east.")];
  await f.enqueue(messages);
  const { status, code, result } = await f.run({ document: true });
  assert.equal(status, "done");
  assert.equal(code, "embedding_failed");
  assert.equal(f.calls.puts, 1);
  assert.deepEqual(result.cards, []);
  assert.deepEqual(await f.cards(), []);
  assert.deepEqual((await f.raw()).items.map(({ messageId }) => messageId).sort(), messages.map(({ id }) => id));
});

test("invalid and unavailable document options fail before claiming or sending", async () => {
  for (const [options, document, code] of [
    [{}, "yes", "invalid_input"],
    [{ supported: false }, true, "capability_unavailable"],
    [{ enabled: false }, true, "capability_unavailable"],
  ]) {
    const f = fixture(options);
    await f.enqueue();
    await assert.rejects(f.run({ document }), { code });
    assert.deepEqual(f.calls, { claims: 0, extracts: 0, embedded: [], puts: 0 });
    assert.deepEqual(await f.service.captureStatus(scope, selection.eventId), { status: "pending" });
  }
});
