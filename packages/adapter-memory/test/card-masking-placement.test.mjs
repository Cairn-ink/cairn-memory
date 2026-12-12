import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { capabilities, coreDigest, placePendingCardsBatch } from "@cairn-ink/core";
import { buildDocumentCard, documentCardVisible } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { createMemoryAdapter } from "../src/index.mjs";
import { createFactMatcher } from "../src/fact-match.mjs";
import { createTopicStore } from "../src/topics.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const raw = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";
const overflow = raw + Array.from({ length: 95 }, (_, i) => ` Order ${4100 + i} is $24.50.`).join("");
const ref = ({ id }) => ({ type: "card", id, namespace: null });
const guard = ({ id, contentHash }) => ({ cardId: id, contentHash });

test("a Boolean-only card visibility callback preserves pending, apply and failure behavior", async () => {
  const now = () => 1;
  const { uow, port, runSeed } = createUnitOfWork({}, now, true);
  const placement = createTopicStore(port, capabilities({ placement: true, documentCards: true }),
    () => "topic", now, createFactMatcher(false), {}, async (_tx, _state, _scope, card) => card.id === "visible");
  const cards = ["hidden", "visible"].map(id => ({ id, scope, origin: "import", title: "Guide", body: "Guide body",
    contentHash: id, date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] }));
  await runSeed(scope.owner, tx => port.write(tx, scope, "conditional", () => (getState, _markDirty, run) => {
    getState().documentCards.set(null, new Map(cards.map(card =>
      [card.id, { card, createdAtMs: now(), revision: 1, bodyRevision: 1 }])));
    run.stateWritten = true;
  }));
  const pending = () => uow.run(scope.owner, { readOnly: true }, tx => placement.pendingCards(tx, scope, { limit: 5 }));
  assert.deepEqual(await pending(), cards.map(guard));
  const apply = card => uow.run(scope.owner, {}, async tx => {
    const { indexRevision } = await placement.catalog(tx, scope, { cursor: null, limit: 1 });
    return placement.applyCardPlacement(tx, scope, { indexRevision, cards: [guard(card)] },
      { items: [{ cardId: card.id, parentIds: [] }] });
  });
  await assert.rejects(apply(cards[0]), { code: "revision_conflict" });
  assert.deepEqual((await apply(cards[1])).placed, [{ cardId: "visible", topicIds: [] }]);
  await uow.run(scope.owner, {}, tx => placement.markCardsFailed(tx, scope, ["hidden"], "source_excluded", [guard(cards[0])]));
  assert.deepEqual(await pending(), [guard(cards[1])]);
});

function fixture(fingerprintKey = false) {
  let time = 100;
  const storage = createMemoryAdapter({ documentCardSearch: true, now: () => ++time, capabilities: {
    placement: true, documentCards: true, rawArchive: true, contextRead: true, fingerprintKey,
  } });
  const service = createMemoryService({ storage, config: {}, clock: assemblyClock(), gate: { assertOpen() {} },
    embedder: null, model: { model: "fixture", contextWindow: 8192, countTokens: () => 1,
      async call() { assert.fail("Delivery must stay local"); } },
    tokens: { countTokens: () => 1 }, contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  const { uow, documentCards, placement } = storage;
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
  const receipts = [];
  const offered = [];
  async function round(onClassify, override) {
    return placePendingCardsBatch({
      ...storage, scope,
      placement: { ...placement, ...override, async markCardsFailed(tx, target, ids, code, ...rest) {
        receipts.push({ ids: [...ids], code });
        return placement.markCardsFailed(tx, target, ids, code, ...rest);
      } },
      async classify({ cards }, _catalog, { validateFresh }) {
        offered.push(cards.map(({ cardId }) => cardId));
        await validateFresh();
        await onClassify?.();
        return { items: cards.map(({ cardId }) => ({ cardId, parentIds: [] })) };
      },
    });
  }
  async function put(id, body, router = false) {
    const card = { id, scope, origin: "manual", title: "Kiln notes", body, contentHash: id,
      date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
    if (router) {
      const session = { client: "fixture", sessionId: id };
      const message = { id, content: body, role: "user", occurredAtMs: 1 };
      await write(tx => storage.raw.archive(tx, { ...session, scope, eventId: id, payloadDigest: "a".repeat(64) }, [message]));
      const { card: built } = await buildDocumentCard(message, {
        scope, client: session.client, canonicalSessionKey: session.sessionId,
      });
      // Distinct card text isolates the archived source comparison.
      Object.assign(card, { id: built.id, origin: "router", body: "Kiln notes from the archived source.",
        sourceMessage: { ...session, messageId: id } });
    }
    assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
    return card;
  }
  async function textFact(text = masked, marked = true, origin = "edit") {
    await storage.harness.seedFact(scope.owner, { ...scope, kind: "text", origin, mode: "exact", actionId: "text-fact",
      text: { digests: [await coreDigest(text)], ...(marked && { maskedSpans: 1 }) } });
  }
  const state = async () => {
    const [owner] = await storage.harness.dump();
    return { cards: owner.documentCards, topics: owner.topics, raw: owner.rawRows };
  };
  async function verdict(card) {
    const [input] = await read(tx => documentCards.visibilityInputs(tx, scope, [ref(card)]));
    return documentCardVisible(input);
  }
  async function assertHidden(card) {
    assert.equal(await read(tx => documentCards.get(tx, scope, card.id)), null);
    assert.ok(!(await read(tx => documentCards.list(tx, scope))).some(({ id }) => id === card.id));
    assert.deepEqual(await read(tx => storage.fence.assertVisible(tx, readSet, [ref(card)])), []);
    assert.deepEqual((await service.find(scope, "kiln", { kinds: ["card"] })).cards, []);
    assert.deepEqual((await service.readContext(readSet, { query: "kiln", types: ["card"],
      intent: "current", semantic: false, representation: "representation-v2" })).assembly.items, []);
  }
  return { storage, read, write, round, put, textFact, state, verdict, receipts, offered, assertHidden };
}

test("a router card with a masked-only Raw source stays pending without a failure or delivery", async () => {
  const f = fixture();
  const card = await f.put("router", raw, true);
  await f.textFact();
  const before = await f.state();
  assert.deepEqual(await f.round(), { status: "idle" });
  assert.deepEqual(f.offered, []);
  assert.deepEqual(f.receipts, []);
  assert.deepEqual(await f.state(), before);
  assert.equal((await f.verdict(card)).disposition, "masked-only");
  assert.equal((await f.verdict(card)).reason, "source_withheld");
  await f.assertHidden(card);
});

test("a mask-key failure stays pending and placing succeeds when the key is readable again", async () => {
  const f = fixture(true);
  const card = await f.put("router", raw, true);
  await f.textFact("Unrelated [REDACTED] contact.");
  const original = f.storage.keys.retainedDigesters;
  f.storage.keys.retainedDigesters = async () => { throw new Error("Cannot load retained key"); };
  const before = await f.state();
  assert.deepEqual(await f.round(), { status: "idle" });
  assert.deepEqual(f.receipts, []);
  assert.deepEqual(f.offered, []);
  assert.deepEqual(await f.state(), before);
  const verdict = await f.verdict(card);
  assert.deepEqual([verdict.disposition, verdict.reason], ["unavailable", "source_withheld"]);
  await f.assertHidden(card);
  f.storage.keys.retainedDigesters = original;
  assert.deepEqual((await f.round()).placed.map(({ cardId }) => cardId), [card.id]);
  assert.deepEqual(f.receipts, []);
});

for (const [label, content, target] of [
  ["masked-only", raw, masked],
  ["unavailable", overflow, "Unrelated [REDACTED] contact."],
]) {
  test(`five ${label} cards ahead of a visible card consume no offers or counters`, async () => {
    const f = fixture();
    for (let i = 0; i < 5; i++) await f.put(`hidden-${i}`, content);
    const visible = await f.put("visible", "Kiln shelves hold ten clay molds.");
    await f.textFact(target);
    assert.deepEqual((await f.round()).placed.map(({ cardId }) => cardId), [visible.id]);
    assert.deepEqual(f.offered, [[visible.id]]);
    assert.deepEqual(f.receipts, []);
    const { topics } = await f.state();
    assert.deepEqual(topics[0].cardFailures, []);
    assert.equal(topics[0].cardOutcomes.length, 1);
  });
}

test("an original hide still receives source_excluded once", async () => {
  const f = fixture();
  const hidden = await f.put("original", raw);
  await f.textFact(raw, false);
  const pending = () => f.read(tx => f.storage.placement.pendingCards(tx, scope, { limit: 5 }));
  assert.deepEqual(await pending(), [guard(hidden)]);
  assert.deepEqual(await f.round(), { status: "idle" });
  assert.deepEqual(f.receipts, [{ ids: [hidden.id], code: "source_excluded" }]);
  const { topics } = await f.state();
  assert.equal(topics[0].cardFailures.length, 1);
  await f.round();
  assert.equal(f.receipts.length, 1);
  assert.deepEqual(await pending(), []);
});

test("masked Raw ancestors in another namespace do not fill the pending quota", async () => {
  const f = fixture();
  const namespace = "archive";
  const archivedScope = { ...scope, namespace };
  const messages = Array.from({ length: 5 }, (_, i) => ({
    id: `ancestor-${i}`, role: "user", content: raw, occurredAtMs: 1,
  }));
  const key = { scope: archivedScope, client: "fixture", sessionId: "archive", eventId: "archive",
    payloadDigest: "a".repeat(64) };
  await f.write(async tx => {
    assert.equal((await f.storage.raw.archive(tx, key, messages)).archived, messages.length);
    await f.storage.raw.recordLineage(tx, key, messages);
  });
  for (const { id } of messages) await f.put(id, raw, true);
  const visible = await f.put("visible", "Kiln shelves hold ten clay molds.");
  await f.storage.harness.seedFact(scope.owner, { ...archivedScope, kind: "text", origin: "forget", mode: "exact",
    actionId: "archive-fact", text: { digests: [await coreDigest(masked)], maskedSpans: 1 } });
  assert.deepEqual((await f.round()).placed?.map(({ cardId }) => cardId), [visible.id]);
  assert.deepEqual([f.offered, f.receipts], [[[visible.id]], []]);
});

test("an unmarked memory round keeps the base visibility, key and signing counts", async t => {
  const f = fixture(true);
  await f.put("hidden", raw, true);
  const visible = await f.put("visible", "Kiln shelves hold ten clay molds.", true);
  await f.textFact(raw, false);
  await f.storage.harness.seedFact(scope.owner, { ...scope, namespace: "other", kind: "text", origin: "forget",
    mode: "exact", actionId: "other-fact", text: { digests: [await coreDigest(masked)], maskedSpans: 1 } });
  const { documentCards, keys } = f.storage;
  const reads = t.mock.method(documentCards, "visibilityInputs").mock;
  const keyLoads = t.mock.method(keys, "userKey").mock;
  const signs = t.mock.method(crypto.subtle, "sign").mock;
  assert.deepEqual((await f.round()).placed.map(({ cardId }) => cardId), [visible.id]);
  assert.equal(f.receipts.length, 1);
  assert.deepEqual([reads.callCount(), keyLoads.callCount(), signs.callCount()], [2, 3, 254]);
});

test("listForPurge keeps the legacy card evidence shape", async () => {
  const f = fixture();
  const card = await f.put("retained", raw);
  const entries = await f.read(tx => f.storage.documentCards.listForPurge(tx, scope));
  assert.deepEqual(entries, [{
    cardId: card.id, amendments: [],
    input: {
      card: { id: card.id, scope, origin: card.origin, title: card.title, body: card.body,
        sourceMessage: null, sourceMemories: [], canonicalSessionKey: null },
      requestedScope: scope, memoryStates: new Map(), sourceWithheld: false, textFacts: [], fingerprintKey: null,
    },
  }]);
});

test("a fact written at adapter apply leaves the offer and counters unchanged", async () => {
  const f = fixture();
  const card = await f.put("race", raw);
  const { placement, suppressions } = f.storage;
  const fact = { ...scope, kind: "text", mode: "exact", origin: "edit", actionId: "race",
    text: { digests: [await coreDigest(masked)], maskedSpans: 1 } };
  const result = await f.round(undefined, {
    async applyCardPlacement(tx, target, basedOn, proposal) {
      await suppressions.writeFact(tx, fact, "a".repeat(64));
      const { indexRevision } = await placement.catalog(tx, target, { cursor: null, limit: 1 });
      return placement.applyCardPlacement(tx, target, { ...basedOn, indexRevision }, proposal);
    },
  });
  assert.deepEqual(result, { status: "idle" });
  assert.deepEqual(f.offered, [[card.id]]);
  assert.deepEqual(f.receipts, []);
  await f.write(tx => placement.markCardsFailed(tx, scope, [card.id], "source_excluded", [guard(card)]));
  assert.deepEqual((await f.state()).topics, []);
});
