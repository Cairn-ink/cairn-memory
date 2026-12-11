import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { readRawRow } from "../src/raw-rows.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, testAccess } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const otherOwner = { ...scope, owner: "other-owner" };
const session = { client: "client", sessionId: "first" };
const otherSession = { ...session, sessionId: "second" };
const source = { kind: "mcp", client: null, sessionId: null };
const now = Date.UTC(2026, 0, 1, 12);
const outsideWindow = 2 * 60 * 60_000;
const query = "quartz";
const sentence = "Quartz shards are blue.";
const line = sentence + " Keep them dry.";
const fourSentences = line + " Use a cloth. Set them aside.";
const longSentence = ("Quartz shards are blue and " + "very ".repeat(300)).slice(0, 1_499) + ".";
const longPassage = longSentence + " " + ("Keep the quartz dry and " + "safe ".repeat(200)).slice(0, 499) + ".";

const longTurn = ("Inspect the seedlings every morning. ").repeat(240).slice(0, 8_000 - sentence.length - 2) +
  ". " + sentence;
const documentTurn = "Remember this garden guide.\n" + "Inspect the seedlings every morning.\n".repeat(80) +
  "\n" + line + "\nApply mulch.";
const message = (id, content, lag = outsideWindow) => ({ id, role: "user", content, occurredAtMs: now - lag });

async function capture(service, ownerScope, address, messages) {
  const selection = { ...address, eventId: address.sessionId };
  assert.equal((await service.enqueueCapture(ownerScope, { ...selection, messages })).status, "accepted");
  assert.equal((await service.runCapture(ownerScope, selection)).status, "done");
}

async function assertVisible(storage, service, ownerScope, expected) {
  const readSet = { owner: ownerScope.owner, namespaces: [ownerScope.namespace], accessGenerations: [1] };
  assert.equal(await storage.maintainContextRaw(readSet), true);
  const { assembly, diagnostics } = await service.readContext(readSet, {
    query, types: ["memory"], intent: "current", semantic: false, raw: true, deadlineMs: 5_000,
  });
  assert.equal(diagnostics.coverage.raw, "included");
  const contextIds = assembly.items.flatMap(item => [
    ...(item.ref.type === "raw" ? [item.ref.messageId] : []),
    ...(item.evidence ?? []).map(({ ref }) => ref.messageId),
  ]);
  assert.deepEqual([...new Set(contextIds)].sort(), expected, "Context Read Raw");
  const found = await service.find(ownerScope, query, { kinds: ["raw"] });
  assert.equal(found.layers.raw.status, "ok");
  assert.deepEqual(found.raw.map(({ messageId }) => messageId).sort(), expected, "Raw search");
  const page = await service.listRawMessages(ownerScope, { cursor: null, limit: 10 });
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.items.map(({ messageId }) => messageId).sort(), expected, "Raw list");
}

for (const { label, lag, text, content, card } of [
  { label: "a within the window", lag: 5 * 60_000, text: sentence, content: longTurn },
  { label: "b outside the window", lag: outsideWindow, text: sentence, content: longTurn },
  { label: "a complete line outside the window", lag: outsideWindow, text: line, content: documentTurn, card: true },
  { label: "two sentences inside a longer line", lag: outsideWindow, text: line,
    content: "Sort the shelf first. " + line + " Then label the jars." },
  { label: "two sentences across a line break", lag: outsideWindow, text: line,
    content: "Sort the shelf first.\n" + sentence + "\nKeep them dry.\nThen label the jars." },
  { label: "four sentences inside a longer line", lag: outsideWindow, text: fourSentences,
    content: "Sort the shelf first. " + fourSentences + " Then label the jars." },
  { label: "one sentence of 1,500 units after a short one", lag: outsideWindow, text: longSentence,
    content: "Before. " + longSentence + " After." },
  { label: "a 2,000-unit passage of two sentences", lag: outsideWindow, text: longPassage,
    content: "Before. " + longPassage + " After." },
  { label: "four sentences split across lines", lag: outsideWindow, text: fourSentences,
    content: "Sort the shelf first.\n" + sentence + " Keep them dry.\nUse a cloth.\nSet them aside. Then label the jars." },
]) {
  test(`keyless forget hides Raw for ${label}`, async t => {
    const { path, remove } = scratch();
    let store;
    t.after(async () => {
      try {
        await store?.close();
      } finally {
        remove();
      }
    });
    store = await openStorage(path);
    const adapter = createSqliteAdapter(store, {
      now: () => now, capabilities: { contextRead: true, contextRawRead: true, documentCards: true },
    });
    assert.equal(adapter.capabilities.fingerprintKey, false);
    assert.equal(await adapter.keys.userKey(scope.owner), null);
    const documentCardSessionKey = ({ client, sessionId }) => adapter.hashSessionKey(scope, client, sessionId);
    const service = createMemoryService({
      storage: adapter, clock: { ...assemblyClock(), nowMs: () => now },
      config: { explicitWindowFence: { enabled: true }, documentCards: { enabled: true } },
      documentCardSessionKey,
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
      gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
      model: { model: "fixture", contextWindow: 32_768, countTokens: fixtureCount,
        async call() { return { items: [] }; } },
      embedder: { model: "fixture", dimensions: 1, async embed(texts) { return texts.map(() => new Float32Array([1])); } },
    });
    const matched = message("matched", content, lag);
    const sibling = message("sibling", "Rose quartz is available.");
    const partial = message("partial", "Check the claim (" + text + ") before sorting.");
    const elsewhere = message("elsewhere", "Quartz weighs more than cork.");
    await capture(service, scope, session, [matched, sibling, partial]);
    await capture(service, scope, otherSession, [elsewhere]);
    await capture(service, otherOwner, session, [matched]);

    let cardId;
    if (card) {
      const built = await buildDocumentCard(matched, {
        scope, client: session.client, canonicalSessionKey: documentCardSessionKey(session),
      });
      cardId = built.card.id;
      assert.equal((await service.readCard(scope, cardId)).status, "found");
    }
    await assertVisible(adapter, service, scope, ["elsewhere", "matched", "partial", "sibling"]);
    await assertVisible(adapter, service, otherOwner, ["matched"]);

    const saved = await service.save(scope, text, source, "fact");
    assert.equal(saved.status, "saved");
    assert.equal(saved.item.createdAtMs, now);
    assert.equal((await service.forget(scope, saved.item.id, source)).status, "forgotten");

    await assertVisible(adapter, service, scope, ["elsewhere", "partial", "sibling"]);
    await assertVisible(adapter, service, otherOwner, ["matched"]);
    if (cardId) assert.equal((await service.readCard(scope, cardId)).status, "not_found");
    const retained = await testAccess({ adapter, port: store.port }, scope, {}, db =>
      readRawRow(db, scope, session, matched.id));
    assert.deepEqual(retained?.message, matched);
  });
}
