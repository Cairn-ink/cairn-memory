import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { CoreError, coreDigest, placePendingCardsBatch } from "@cairn-ink/core";
import { buildDocumentCard, documentCardVisible } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { createIndexRevisions } from "../src/index-revisions.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { createTopicCardPlacement } from "../src/topic-card-placement.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const raw = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";
const overflow = raw + Array.from({ length: 95 }, (_, i) => ` Order ${4100 + i} is $24.50.`).join("");
const guard = ({ id, contentHash }) => ({ cardId: id, contentHash });
const ref = ({ id }) => ({ type: "card", id, namespace: null });

test("a Boolean-only SQLite card reader preserves pending, apply and failure behavior", async t => {
  const f = await fixture(t);
  const hidden = await f.put("hidden", "A hidden guide.");
  const visible = await f.put("visible", "A visible guide.");
  const revisions = createIndexRevisions(f.local.uow, f.local.port);
  const placement = createTopicCardPlacement(f.local.port, revisions, {
    inputReader: () => () => null,
    fileableBatch: () => async (_input, card) => card.id === visible.id,
  }, () => 1, {}, { create: () => ({ createdTopics: [], topicIds: () => [] }) });
  const pending = () => revisions.run(scope.owner, { readOnly: true }, tx => placement.pendingCards(tx, scope, { limit: 5 }));
  assert.deepEqual(await pending(), [guard(visible)]);
  const apply = async card => {
    const { indexRevision } = await f.read(tx => f.storage.placement.catalog(tx, scope, { cursor: null, limit: 1 }));
    return revisions.run(scope.owner, {}, tx =>
      placement.applyCardPlacement(tx, scope, { indexRevision, cards: [guard(card)] },
        { items: [{ cardId: card.id, parentIds: [] }] }));
  };
  await assert.rejects(apply(hidden), { code: "revision_conflict" });
  assert.deepEqual((await apply(visible)).placed, [{ cardId: visible.id, topicIds: [] }]);
  await revisions.run(scope.owner, {}, tx => placement.markCardsFailed(tx, scope, [hidden.id], "source_excluded", [guard(hidden)]));
  assert.ok((await f.tables()).failures.some(({ card_id, code, attempts }) =>
    card_id === hidden.id && code === "source_excluded" && attempts === 1));
});

async function textFact(text, marked) {
  return { ...scope, kind: "text", origin: "edit", mode: "exact", actionId: "text-fact",
    text: { digests: [await coreDigest(text)], ...(marked && { maskedSpans: 1 }) } };
}

async function fixture(t) {
  const file = scratch();
  let local;
  t.after(async () => {
    try { await local?.close(); }
    finally { file.remove(); }
  });
  local = await openStorage(file.path);
  let time = 100;
  const options = { now: () => ++time, capabilities: {
    placement: true, documentCards: true, contextRead: true,
  } };
  const storage = createSqliteAdapter(local, options);
  const { uow, documentCards } = storage;
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  const write = fn => uow.run(scope.owner, {}, fn);
  const cards = [];
  const receipts = [];
  const offered = [];
  const service = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  const findService = createMemoryService({ clock: assemblyClock(), config: {}, embedder: null,
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 }, storage: {
    ...storage, capabilities: { ...storage.capabilities, documentCardSearch: true },
    // SQLite supplies card visibility evidence but has no native Find card candidate channel.
    documentCardCandidates: {
      async lexical() { return { rows: cards.map(card => ({ ref: ref(card), score: 1, updatedAtUs: 1n })) }; },
      async vector() { return { rows: [], coverage: { complete: false } }; },
    },
  } });
  async function put(id, body) {
    const card = { id, scope, origin: "manual", title: "Kiln notes", body, contentHash: sha256(body),
      date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
    assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
    cards.push(card);
    return card;
  }
  async function round(override, { adapter = storage, targetScope = scope, onClassify } = {}) {
    const { placement } = adapter;
    return placePendingCardsBatch({
      ...adapter, scope: targetScope,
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
  const tables = () => read(tx => local.port(tx, scope.owner, {}, db => ({
    cards: db.prepare("SELECT * FROM cairn_document_cards ORDER BY id").all(),
    failures: db.prepare("SELECT * FROM cairn_document_card_failures ORDER BY card_id").all(),
    outcomes: db.prepare("SELECT * FROM cairn_document_card_outcomes ORDER BY card_id").all(),
    memberships: db.prepare("SELECT * FROM cairn_document_card_memberships ORDER BY card_id").all(),
    topics: db.prepare("SELECT * FROM cairn_topics ORDER BY id").all(),
  })));
  async function assertHidden(card) {
    assert.equal(await read(tx => documentCards.get(tx, scope, card.id)), null);
    assert.deepEqual(await read(tx => documentCards.list(tx, scope)), []);
    assert.deepEqual(await read(tx => storage.fence.assertVisible(tx, readSet, [ref(card)])), []);
    const found = await findService.find(scope, "kiln", { kinds: ["card"] });
    assert.deepEqual(found.layers.card, { status: "ok", count: 0 });
    assert.deepEqual(found.cards, []);
    assert.deepEqual((await service.readContext(readSet, { query: "kiln", types: ["card"], intent: "current",
      semantic: false, representation: "representation-v2" })).assembly.items, []);
  }
  return { storage, local, options, read, write, put, round, tables, receipts, offered, assertHidden };
}

for (const [label, body, text] of [
  ["masked-only", raw, masked],
  ["unavailable", overflow, "Unrelated [REDACTED] contact."],
]) {
  test(`a card with disposition ${label} is hidden from delivery with its persistent state unchanged`, async t => {
    const f = await fixture(t);
    const card = await f.put("hidden", body);
    await seedFact(f.storage, await textFact(text, true));
    const before = await f.tables();
    assert.deepEqual(await f.round(), { status: "idle" });
    assert.deepEqual(f.receipts, []);
    assert.deepEqual(f.offered, []);
    assert.deepEqual(await f.tables(), before);
    const [input] = await f.read(tx => f.storage.documentCards.visibilityInputs(tx, scope, [ref(card)]));
    const verdict = await documentCardVisible(input);
    assert.deepEqual([verdict.disposition, verdict.reason], [label, "text_withheld"]);
    await f.assertHidden(card);
    if (label === "unavailable") {
      // The SQLite adapter is keyless. Remove the marked evidence to make the next read comparable.
      await f.write(tx => f.local.port(tx, scope.owner, { write: true }, db =>
        db.prepare("DELETE FROM cairn_suppression_facts").run()));
      assert.deepEqual((await f.round()).placed.map(({ cardId }) => cardId), [card.id]);
    }
  });

  test(`five ${label} cards ahead of a visible card leave the visible quota available`, async t => {
    const f = await fixture(t);
    for (let i = 0; i < 5; i++) await f.put(`hidden-${i}`, body);
    const visible = await f.put("visible", "Kiln shelves hold ten clay molds.");
    await seedFact(f.storage, await textFact(text, true));
    assert.deepEqual((await f.round()).placed.map(({ cardId }) => cardId), [visible.id]);
    assert.deepEqual(f.offered, [[visible.id]]);
    assert.deepEqual(f.receipts, []);
    const { outcomes, failures } = await f.tables();
    assert.deepEqual(outcomes.map(({ card_id }) => card_id), [visible.id]);
    assert.deepEqual(failures.map(({ card_id }) => card_id), [visible.id]);
  });
}

test("an original SQLite hide leaves no failure and places after visibility returns", async t => {
  const f = await fixture(t);
  const card = await f.put("original", raw);
  await seedFact(f.storage, await textFact(raw, false));
  assert.deepEqual(await f.round(), { status: "idle" });
  assert.deepEqual([f.offered, f.receipts, (await f.tables()).failures], [[], [], []]);
  await f.write(tx => f.local.port(tx, scope.owner, { write: true }, db =>
    db.prepare("DELETE FROM cairn_suppression_facts").run()));
  assert.deepEqual((await f.round()).placed.map(({ cardId }) => cardId), [card.id]);
  assert.deepEqual(f.receipts, []);
});

for (const [name, restriction] of [["paused", { paused: "1" }], ["disabled", { enabled: "0" }]]) {
  test(`router cards still place after a ${name} SQLite namespace resumes`, async t => {
    const f = await fixture(t);
    const project = "kiln";
    const targetScope = { ...scope, namespace: "project\0" + project };
    const source = { client: "fixture", sessionId: "session", messageId: "turn" };
    const message = { id: source.messageId, role: "user", content: raw, occurredAtMs: 1 };
    const { card } = await buildDocumentCard(message, {
      scope: targetScope, client: source.client,
      canonicalSessionKey: f.storage.hashSessionKey(targetScope, source.client, source.sessionId),
    });
    const record = { ...card, scope: targetScope, origin: "router", sourceMessage: source, sourceMemories: [], stale: [],
      contentHash: sha256(card.body), sentences: card.sentences.map(({ start, end }) => ({ start, end, source })) };
    await f.write(async tx => {
      const key = { scope: targetScope, client: source.client, sessionId: source.sessionId,
        eventId: source.messageId, payloadDigest: "a".repeat(64) };
      assert.equal((await f.storage.raw.archive(tx, key, [message])).archived, 1);
      assert.equal((await f.storage.documentCards.put(tx, targetScope, record)).status, "inserted");
    });
    const controls = {
      storeId: "store", evidence: { scopedCaptureControls: true, localRawPrivacy: false, consent: [], rawControls: [],
        episodeControls: [{ owner_id: scope.owner, scope: "project", project_id: project,
          generation: "restricted", paused: "0", enabled: "1", ...restriction }] },
    };
    const adapter = createSqliteAdapter({ ...f.local, controls }, f.options);
    assert.deepEqual(await f.round(undefined, { adapter, targetScope }), { status: "idle" });
    assert.deepEqual([f.offered, f.receipts, (await f.tables()).failures], [[], [], []]);
    assert.deepEqual((await f.round(undefined, { targetScope })).placed.map(({ cardId }) => cardId), [card.id]);
    assert.deepEqual(f.receipts, []);
  });
}

test("an unmarked SQLite round keeps the base visibility, key and signing counts", async t => {
  const f = await fixture(t);
  await f.put("visible", raw);
  await seedFact(f.storage, await textFact("An unrelated record.", false));
  const { documentCards, keys } = f.storage;
  const reads = t.mock.method(documentCards, "visibilityInputs").mock;
  const keyLoads = t.mock.method(keys, "userKey").mock;
  const signs = t.mock.method(crypto.subtle, "sign").mock;
  assert.deepEqual(await f.round(undefined, { onClassify() { throw new CoreError("model_timeout"); } }),
    { status: "failed", error: { code: "model_timeout", retryable: false } });
  assert.deepEqual([reads.callCount(), keyLoads.callCount(), signs.callCount()], [3, 0, 0]);
  reads.resetCalls();
  keyLoads.resetCalls();
  signs.resetCalls();
  await f.put("unfenced", "Another kiln record.");
  const adapter = { ...f.storage, fence: { async assertVisible() { return []; } } };
  assert.deepEqual(await f.round(undefined, { adapter }), { status: "idle" });
  assert.ok(f.receipts.some(({ code }) => code === "source_excluded"));
  assert.deepEqual([reads.callCount(), keyLoads.callCount(), signs.callCount()], [0, 0, 0]);
});

test("a fact written at adapter apply produces no placement or failure write", async t => {
  const f = await fixture(t);
  const card = await f.put("late", raw);
  const { placement, suppressions } = f.storage;
  const fact = await textFact(masked, true);
  const result = await f.round({
    async applyCardPlacement(tx, target, basedOn, proposal) {
      await suppressions.writeFact(tx, fact, "a".repeat(64));
      // Read the transaction's current index so apply reaches the card visibility guard.
      const { indexRevision } = await placement.catalog(tx, target, { cursor: null, limit: 1 });
      return placement.applyCardPlacement(tx, target, { ...basedOn, indexRevision }, proposal);
    },
  });
  assert.deepEqual(result, { status: "idle" });
  assert.deepEqual(f.offered, [[card.id]]);
  assert.deepEqual(f.receipts, []);
  await f.write(tx => placement.markCardsFailed(tx, scope, [card.id], "source_excluded", [guard(card)]));
  const { failures, outcomes, memberships } = await f.tables();
  assert.deepEqual([failures, outcomes, memberships], [[], [], []]);
});
