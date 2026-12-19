import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { syntheticHooks } from "@cairn-ink/conformance/host-write-hooks";
import { placePendingCardsBatch } from "@cairn-ink/core";
import { coreDigest, hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { readTimeMaskedPassageWithholding } from "../../core/src/privacy/legacy-passages.mjs";
import { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts } from "../../core/src/privacy/text.mjs";
import { readTimeMaskedTextWithholding } from "../../core/src/privacy/withholds.mjs";
import { buildDocumentCard, documentCardVisible } from "../../core/src/routing/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const session = { client: "fixture", sessionId: "conversation" };
const address = { ...session, messageId: "turn" };
const origin = { kind: "mcp", client: null, sessionId: null };
const ancestor = { ...scope, namespace: "archive" };
const rawText = "The kiln contact is fixture@example.net.";
const maskedText = "The kiln contact is [REDACTED].";
const passageTail = " The kiln handbook stays by the window.".repeat(18);
const rawPassage = `Opening. ${rawText}${passageTail} Closing.`;
const maskedPassage = `Opening. ${maskedText}${passageTail} Closing.`;
const query = "kiln";
const page = { cursor: null, limit: 10 };
const receipt = { ...session, eventId: address.messageId, role: "user", occurredAtMs: 1 };
const retainedText = "The pottery shelf needs a brace.";
const replacement = "The pottery shelf now has a brace.";

function fixture({ fingerprintKey = true, hostWriteHooks, documentCapture = false } = {}) {
  const clock = assemblyClock();
  const storage = createMemoryAdapter({ now: clock.nowMs, hostWriteHooks: !!hostWriteHooks, capabilities: {
    fingerprintKey, rawArchive: true, rawCorrections: true, contextRead: true, contextRawRead: true,
    inspect: true, documentCards: true, placement: true, embeddingRequiredOnInsert: false,
  } });
  const service = createMemoryService({ storage, clock, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    ...(hostWriteHooks && { hostWriteHooks }), config: {
      explicitWindowFence: { enabled: false }, ...(documentCapture && { documentCards: { enabled: true } }),
    },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
    embedder: { model: "fixture", dimensions: 1, async embed(texts) { return texts.map(() => Float32Array.of(1)); } },
    model: { model: "fixture", contextWindow: 32_768, countTokens: () => 1, async call() {
      return { items: [{ content: retainedText, kind: "fact", confidence: 1, sourceIndices: [0] }] };
    } },
  });
  const write = run => storage.uow.run(scope.owner, { pauseLock: true }, run);
  const read = run => storage.uow.run(scope.owner, { readOnly: true }, run);
  const message = (content, id = address.messageId) => ({ id, content, role: "user", occurredAtMs: 1 });
  const capture = { ...session, scope, eventId: "event", payloadDigest: "a".repeat(64) };
  const archive = (content, id) => write(tx => storage.raw.archive(tx, capture, [message(content, id)]));
  const search = (q = query) => read(tx => storage.raw.raw(tx, readSet, q, "search", page));
  const list = () => service.listRawMessages(scope, page);
  const applied = async (ref = address) => (await service.readRawApplied(scope, { refs: [ref] }))[0];
  const context = () => service.readContext(readSet, {
    query, types: ["memory"], intent: "current", semantic: false, representation: "representation-v2",
  });
  const addFact = fact => write(tx => storage.suppressions.writeFact(tx, fact, "a".repeat(64)));
  async function shingleFact(factOrigin) {
    const key = await storage.keys.userKey(scope.owner);
    assert.ok(key);
    const { fact } = await predecessorFact(scope, {
      id: "predecessor", revision: 1, createdAtMs: 1, text: maskedText,
      textHash: "sha256:" + (await coreDigest(maskedText)).value,
    }, key, { sha256Hex }, factOrigin);
    assert.ok(fact.text.shingles?.length);
    assert.equal(fact.text.maskedSpans, 1);
    // Keep only shingle evidence for the masked body.
    return { ...fact, text: { ...fact.text, digests: [await coreDigest("An unrelated fixture.")] } };
  }
  async function seedAncestor(content) {
    const key = { ...capture, scope: ancestor, sessionId: "ancestor" };
    await write(async tx => {
      assert.deepEqual(await storage.raw.archive(tx, key, [message(content)]), { archived: 1 });
      await storage.raw.recordLineage(tx, key, [message(content)]);
    });
    await addFact({ ...await legacyFact(), namespace: ancestor.namespace });
  }
  return { storage, service, write, read, message, archive, search, list, applied, context, addFact, shingleFact, seedAncestor };
}

async function legacyFact(factOrigin = "forget", passage = maskedText, mode = "full") {
  return { ...scope, actionId: "passage", origin: factOrigin, kind: "text", mode,
    text: { digests: [await hostedV1Digest(passage)], maskedSpans: 1 } };
}

async function unmarkedFact(origin, text) {
  return { ...scope, actionId: `unmarked-${origin}`, origin, kind: "text", mode: "exact",
    text: { digests: [await coreDigest(text)] } };
}

async function putRouterCard(f, source, body) {
  const { card: built } = await buildDocumentCard(f.message(body, source.messageId),
    { scope, client: source.client, canonicalSessionKey: source.sessionId });
  const card = { id: built.id, scope, origin: "router", title: built.title, body: built.body,
    contentHash: "sha256:" + await sha256Hex(built.body), date: null,
    sourceMessage: source, sourceMemories: [], sentences: [], stale: [] };
  assert.equal((await f.write(tx => f.storage.documentCards.put(tx, scope, card))).status, "inserted");
  return card;
}

// The saved run exceeds the text reader's masked sub-run length. The Raw SHA
// lane can still match it inside the masked whole-message spelling.
const passageFact = (factOrigin = "forget") => legacyFact(factOrigin, maskedText + passageTail, "exact");

for (const [label, content, fact] of [
  ["forget shingles", rawText, f => f.shingleFact("forget")],
  ["edit shingles", rawText, f => f.shingleFact("edit")],
  ["forget SHA passage", rawPassage, () => passageFact()],
  ["original SHA passage", maskedPassage, () => passageFact()],
]) {
  test(label, async t => {
    const f = fixture();
    assert.deepEqual(await f.archive(content), { archived: 1 });
    assert.equal((await f.search()).segments.length, 1);
    assert.equal((await f.list()).items.length, 1);
    assert.equal((await f.applied()).status, "visible");
    assert.equal((await f.context()).assembly.items.some(item => item.layer === "Raw"), true);
    await f.addFact(await fact(f));
    await t.test("Raw search", async () => assert.deepEqual((await f.search()).segments, []));
    await t.test("Raw list", async () => assert.deepEqual((await f.list()).items, []));
    await t.test("readRawApplied", async () => assert.deepEqual(await f.applied(), { status: "not_found" }));
    await t.test("Context Read", async () =>
      assert.deepEqual((await f.context()).assembly.items.filter(item => item.layer === "Raw"), []));
  });
}

test("the Raw SHA passage lane is forget-only", async () => {
  const f = fixture();
  assert.deepEqual(await f.archive(rawPassage), { archived: 1 });
  await f.addFact(await passageFact("edit"));
  assert.equal((await f.search()).segments.length, 1);
});

test("a masked match in an intermediate correction hides the whole history", async t => {
  const f = fixture();
  const original = "The kiln contact is listed on the label.";
  assert.deepEqual(await f.archive(original), { archived: 1 });
  const { root } = await f.read(tx => f.storage.rawCorrections.component(tx, scope, address));
  let amends = null;
  for (const [expectedVersion, after] of [rawText, "The kiln contact uses the front desk."].entries()) {
    const correctionId = crypto.randomUUID();
    const outcome = await f.write(tx => f.storage.rawCorrections.write(tx, scope, {
      groupId: crypto.randomUUID(), members: [{ ...root, expectedVersion, step: {
        correctionId, start: 0, end: original.length, after, createdAtMs: 2 + expectedVersion, amends, state: "active",
      } }],
    }));
    assert.equal(outcome.status, "written");
    amends = correctionId;
  }
  const count = async () => (await f.service.countRawCorrections(scope, { sessions: [session] }))[0].corrections;
  const exported = async () => (await f.service.exportRawCorrections(scope, page)).items;
  assert.equal((await f.applied()).version, 2);
  assert.equal(await count(), 1);
  assert.equal((await exported()).length, 2);
  assert.equal((await f.search()).segments.length, 1);
  await f.addFact(await f.shingleFact("forget"));
  await t.test("readRawApplied", async () => assert.deepEqual(await f.applied(), { status: "not_found" }));
  await t.test("count", async () => assert.equal(await count(), 0));
  await t.test("export", async () => assert.deepEqual(await exported(), []));
  await t.test("Raw search", async () => assert.deepEqual((await f.search()).segments, []));
});

test("forget, import denial and archive leave masked-only addresses stored and undenied", async () => {
  const f = fixture();
  assert.deepEqual(await f.archive(rawText), { archived: 1 });
  const refused = (await f.storage.harness.counters()).rawArchiveRefused;
  await f.addFact(await f.shingleFact("forget"));
  assert.deepEqual(await f.write(tx => f.storage.raw.recordForgottenImportSources(tx, scope, session,
    [f.message(rawText)], { forgotten: [0] })), { denied: 0 });
  assert.deepEqual(await f.archive(rawText, "later"), { archived: 1 });
  assert.equal((await f.storage.harness.counters()).rawArchiveRefused, refused);
  const [owner] = await f.storage.harness.dump();
  assert.deepEqual(owner.rawRows.map(row => row.content), [rawText, rawText]);
  for (const messageId of [address.messageId, "later"]) {
    assert.equal(await f.read(tx => f.storage.suppressions.receiptWithheld(tx, scope, {
      ...address, messageId, role: "user", occurredAtMs: 1, excerpt: retainedText,
    })), false);
  }
});

for (const operation of ["forget", "correct"]) {
  test(`${operation} of a memory with a masked-only predecessor source: forget reports it to the hook, correct returns not_found`, async () => {
    let affected;
    const hook = operation === "forget" ? "onForget" : "onCorrect";
    const f = fixture({ hostWriteHooks: syntheticHooks({
      async [hook](_tx, ctx) { affected = ctx.affectedMessages; },
    }) });
    assert.deepEqual(await f.archive(rawText), { archived: 1 });
    const { status, item } = await f.service.save(scope, retainedText, origin, "fact", { receipt });
    assert.equal(status, "saved");
    await f.addFact(await f.shingleFact("forget"));
    const result = operation === "forget" ? await f.service.forget(scope, item.id, origin)
      : await f.service.correct(scope, item.id, item.revision, replacement, origin);
    assert.equal(result.status, operation === "forget" ? "forgotten" : "not_found");
    if (operation === "correct") {
      const [owner] = await f.storage.harness.dump();
      assert.equal(owner.rows.find(({ row }) => row.id === item.id).row.text, retainedText);
      for (const marker of [item.id, retainedText, replacement, rawText]) assert.ok(!JSON.stringify(result).includes(marker));
    }
    if (operation === "correct") assert.equal(affected, undefined);
    else assert.deepEqual(affected.map(({ client, sessionId, messageId }) => ({ client, sessionId, messageId })), [address]);
  });
}

test("capture verifies a source that matches only after masking", async () => {
  let sources;
  const f = fixture({ hostWriteHooks: syntheticHooks({
    async onCaptureFinish(_tx, ctx) { sources = ctx.sources; },
  }) });
  await f.seedAncestor(`Opening. ${rawText} Closing.`);
  const event = { ...session, eventId: "capture" };
  const content = `Opening. ${rawText} Closing.`;
  assert.equal((await f.service.enqueueCapture(scope, { ...event, messages: [f.message(content)] })).status, "accepted");
  assert.equal((await f.service.runCapture(scope, event)).status, "done");
  assert.deepEqual(sources.map(({ client, sessionId, messageId }) => ({ client, sessionId, messageId })), [address]);
});

test("the capture hook verifies a masked-only source in its own namespace", async () => {
  const f = fixture({ hostWriteHooks: syntheticHooks({}) });
  const message = f.message(rawText);
  const source = { ...address, position: 0, role: message.role, occurredAtMs: message.occurredAtMs };
  assert.deepEqual(await f.archive(rawText), { archived: 1 });
  await f.addFact(await f.shingleFact("forget"));
  assert.deepEqual((await f.search()).segments, []);
  const verified = await f.write(tx => f.storage.hostWriteHookPort.captureSources(tx,
    { ...session, scope, eventId: "event" }, [source], [message]));
  assert.deepEqual(verified, [source]);
});

test("a save through a masked-only source is stored and returns suppressed, and correcting it returns not_found", async () => {
  const f = fixture();
  assert.deepEqual(await f.archive(rawText), { archived: 1 });
  await f.addFact(await f.shingleFact("forget"));
  const saved = await f.service.save(scope, retainedText, origin, "fact", { receipt });
  assert.equal(saved.status, "suppressed");
  const [{ rows: [{ row }] }] = await f.storage.harness.dump();
  assert.equal(row.text, retainedText);
  const corrected = await f.service.correct(scope, row.id, row.revision, replacement, origin, { receipt });
  assert.equal(corrected.status, "not_found");
  const [owner] = await f.storage.harness.dump();
  const stored = owner.rows.find(entry => entry.row.id === row.id);
  assert.equal(stored.row.text, retainedText);
  assert.equal(stored.receipts[0].messageId, address.messageId);
  for (const marker of [row.id, retainedText, replacement, rawText]) {
    assert.ok(!JSON.stringify([saved, corrected]).includes(marker));
  }
});

test("document capture keeps a masked-only source", async () => {
  const f = fixture({ documentCapture: true });
  const event = { ...session, eventId: "document" };
  const content = `Remember this maintenance plan. ${"The hatch opens at 8 each morning. ".repeat(7)}${rawText}`;
  await f.seedAncestor(content);
  assert.equal((await f.service.enqueueCapture(scope, { ...event, messages: [f.message(content)] })).status, "accepted");
  assert.equal((await f.service.runCapture(scope, event)).status, "done");
  const [owner] = await f.storage.harness.dump();
  assert.equal(owner.rawRows.filter(row => row.ref.namespace === scope.namespace).length, 1);
  const cards = owner.documentCards.filter(entry => entry.namespace === scope.namespace)
    .flatMap(entry => entry.cards.map(([, { card }]) => card));
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].sourceMessage, address);
  assert.deepEqual(await f.read(tx => f.storage.documentCards.list(tx, scope)), []);
});

test("Context Read withholds the delivered excerpt and the router card hides", async t => {
  const f = fixture();
  const event = { ...session, eventId: "capture" };
  assert.equal((await f.service.enqueueCapture(scope, { ...event, messages: [f.message(rawText)] })).status, "accepted");
  const done = await f.service.runCapture(scope, event);
  assert.equal(done.status, "done");
  const [item] = done.result.memories;
  const ref = { type: "memory", scope, id: item.id, revision: item.revision };
  const evidence = async () => (await f.service.fetchEvidence(readSet, { refs: [ref], intent: "current" })).items[0];
  const card = await putRouterCard(f, address, "A separate summary.");
  assert.equal((await evidence()).provenance.sources.length, 1);
  const excerpts = async () => (await f.read(tx => f.storage.contextRead.evidence(tx, readSet, [ref], "current")))[0]
    .receipts.map(({ excerpt }) => excerpt);
  assert.deepEqual(await excerpts(), [rawText]);
  assert.equal((await f.service.readCard(scope, card.id)).status, "found");
  await f.addFact(await f.shingleFact("forget"));
  await t.test("Context Read receipt", async () => {
    await assert.rejects(f.service.fetchEvidence(readSet, { refs: [ref], intent: "current" }), error => {
      assert.equal(error.code, "evidence_unavailable");
      for (const marker of [item.id, rawText, retainedText]) assert.ok(!JSON.stringify(error).includes(marker));
      return true;
    });
  });
  await t.test("Context Read excerpt", async () => {
    const slots = await f.read(tx => f.storage.contextRead.evidence(tx, readSet, [ref], "current"));
    assert.deepEqual(slots, [null]);
    for (const marker of [item.id, rawText, retainedText]) assert.ok(!JSON.stringify(slots).includes(marker));
  });
  await t.test("router card source", async () => assert.equal((await f.service.readCard(scope, card.id)).status, "not_found"));
});

for (const unmarked of [false, true]) {
  test(`a namespace with ${unmarked ? "only unmarked text facts" : "no facts"} performs no masking work`, async t => {
    const f = fixture();
    assert.deepEqual(await f.archive(rawText), { archived: 1 });
    assert.deepEqual(await f.archive(rawText, "standalone"), { archived: 1 });
    const saved = await f.service.save(scope, retainedText, origin, "fact", { receipt });
    assert.equal(saved.status, "saved");
    if (unmarked) {
      await f.addFact(await unmarkedFact("forget", maskedText));
      await f.addFact(await unmarkedFact("edit", "The side entrance is [REDACTED]."));
    }
    const key = t.mock.method(f.storage.keys, "userKey");
    const sign = t.mock.method(crypto.subtle, "sign");
    const importKey = t.mock.method(crypto.subtle, "importKey");
    const digest = t.mock.method(crypto.subtle, "digest");
    assert.equal((await f.search()).segments.length, 2);
    assert.equal((await f.list()).items.length, 2);
    assert.equal((await f.applied()).status, "visible");
    const context = await f.read(tx => f.storage.contextRead.raw.search(tx, readSet, query, { limit: 10 }));
    assert.ok(context.turns.some(turn => turn.messageId === "standalone"));
    const ref = { type: "memory", scope, id: saved.item.id, revision: saved.item.revision };
    const [item] = await f.read(tx => f.storage.contextRead.evidence(tx, readSet, [ref], "current"));
    assert.equal(item.receipts.length, 1);
    assert.equal(key.mock.callCount(), 0);
    if (!unmarked) {
      assert.equal(sign.mock.callCount(), 0);
      assert.equal(importKey.mock.callCount(), 0);
    }
    const decoder = new TextDecoder();
    assert.equal(digest.mock.calls.filter(({ arguments: [, bytes] }) => decoder.decode(bytes).includes("[redacted]")).length, 0);
    assert.equal(sign.mock.calls.filter(({ arguments: [, , bytes] }) => decoder.decode(bytes).includes("[redacted]")).length, 0);
  });
}

const overCap = "Order update for the courier. " + Array.from({ length: 90 }, (_, index) =>
  `Order ${4100 + index} is $24.50.`).join(" ");

test("keyless work exhaustion does not deny the address or refuse a cited save", async () => {
  assert.equal(maskedComparisonTexts(overCap, undefined, KEYLESS_MASK_WORK_UNITS), null);
  const f = fixture({ fingerprintKey: false });
  await f.addFact(await legacyFact());
  assert.deepEqual(await f.archive(overCap), { archived: 1 });
  const [owner] = await f.storage.harness.dump();
  assert.equal(owner.rawRows[0].content, overCap);
  const saved = await f.service.save(scope, retainedText, origin, "fact", { receipt });
  assert.equal(saved.status, "suppressed");
  const [{ rows: [{ row }] }] = await f.storage.harness.dump();
  assert.equal(row.text, retainedText);
  for (const marker of [row.id, retainedText, overCap]) assert.ok(!JSON.stringify(saved).includes(marker));
});

test("keyless work exhaustion hides the entire stored Raw turn", async () => {
  const f = fixture({ fingerprintKey: false });
  await f.addFact(await legacyFact());
  assert.deepEqual(await f.archive(overCap), { archived: 1 });
  assert.deepEqual(await f.archive("The courier contact is courier@example.net.", "short"), { archived: 1 });
  assert.deepEqual((await f.search("courier")).segments.map(row => row.messageId), ["short"]);
});

test("a Raw read loads the masked key once and hides rows when loading fails", async t => {
  const f = fixture();
  assert.deepEqual(await f.archive(rawText), { archived: 1 });
  assert.deepEqual(await f.archive("A separate kiln note.", "another"), { archived: 1 });
  await f.addFact(await f.shingleFact("forget"));
  const key = t.mock.method(f.storage.keys, "userKey", async () => { throw new Error("Key unavailable"); });
  assert.deepEqual((await f.search()).segments, []);
  assert.equal(key.mock.callCount(), 1);
});

test("rotation preserves masked-only matches and keeps unrelated contact rows and cards visible", async t => {
  const f = fixture();
  const clear = { ...address, messageId: "unrelated" };
  const contact = "The kiln delivery desk uses courier@example.net.";
  assert.deepEqual(await f.archive(rawText), { archived: 1 });
  assert.deepEqual(await f.archive(contact, clear.messageId), { archived: 1 });
  const hiddenCard = await putRouterCard(f, address, "A separate summary.");
  const clearCard = await putRouterCard(f, clear, contact);
  const oldKey = await f.storage.keys.userKey(scope.owner);
  const unrelated = await unmarkedFact("forget", "Unrelated fixture text.");
  const shingle = await f.shingleFact("forget");
  const ancestorMessages = [f.message(rawText), f.message(`Opening. ${contact} Closing.`, clear.messageId)];
  assert.deepEqual(await f.write(tx => f.storage.raw.archive(tx, { ...session, scope: ancestor,
    eventId: "ancestor", payloadDigest: "a".repeat(64) }, ancestorMessages)), { archived: 2 });
  // The unrelated MAC keeps the shingle domain live without supplying an exact match.
  await f.addFact({ ...shingle, namespace: ancestor.namespace,
    text: { ...shingle.text, digests: [...shingle.text.digests, await coreDigest("Unrelated fixture text.", oldKey)] } });
  await f.addFact({ ...unrelated, actionId: "masked-contact",
    text: { digests: [...unrelated.text.digests, await coreDigest(maskedText, oldKey)], maskedSpans: 1 } });
  assert.deepEqual((await f.search()).segments.map(row => row.messageId), [clear.messageId]);
  await f.storage.harness.setFingerprintSecret("rotated-test-secret");
  assert.notEqual((await f.storage.keys.userKey(scope.owner)).id, oldKey.id);

  await t.test("Raw search", async () =>
    assert.deepEqual((await f.search()).segments.map(row => row.messageId), [clear.messageId]));
  await t.test("Raw list", async () =>
    assert.deepEqual((await f.list()).items.map(row => row.messageId), [clear.messageId]));
  await t.test("retained shingles keep unrelated contact text comparable", async () => {
    const result = await f.read(tx => f.storage.raw.raw(tx,
      { ...readSet, namespaces: [ancestor.namespace] }, query, "search", page));
    assert.deepEqual(result.segments.map(row => row.messageId), [clear.messageId]);
  });
  await t.test("Context Read", async () => {
    const rawItems = (await f.context()).assembly.items.filter(item => item.layer === "Raw");
    assert.equal(rawItems.length, 1);
    const raw = await f.read(tx => f.storage.contextRead.raw.search(tx, readSet, query, { limit: 10 }));
    assert.deepEqual(raw.turns.map(turn => turn.messageId), [clear.messageId]);
  });
  await t.test("W2 applied read", async () => {
    assert.deepEqual(await f.applied(), { status: "not_found" });
    assert.equal((await f.applied(clear)).status, "visible");
  });
  await t.test("router card text retains the previous signer", async () => {
    const [input] = await f.read(tx => f.storage.documentCards.visibilityInputs(tx, scope,
      [{ type: "card", id: clearCard.id, namespace: scope.namespace }]));
    const { digesters } = await input.maskedTextKeys();
    assert.ok(digesters?.some(digester => digester.keyId === oldKey.id));
  });
  await t.test("router source and placement", async () => {
    const [input] = await f.read(tx => f.storage.documentCards.visibilityInputs(tx, scope,
      [{ type: "card", id: hiddenCard.id, namespace: scope.namespace }]));
    assert.equal((await documentCardVisible(input)).disposition, "masked-only");
    assert.equal((await f.service.readCard(scope, hiddenCard.id)).status, "not_found");
    assert.equal((await f.service.readCard(scope, clearCard.id)).status, "found");
    const result = await placePendingCardsBatch({ ...f.storage, scope, async classify({ cards }) {
      assert.deepEqual(cards.map(({ cardId }) => cardId), [clearCard.id]);
      return { items: [{ cardId: clearCard.id, parentIds: [] }] };
    } });
    assert.deepEqual(result.placed?.map(({ cardId }) => cardId), [clearCard.id]);
  });
});

test("mixed text facts agree with the unfiltered masked readers through a full list walk", async () => {
  const f = fixture();
  const originalMatch = "The kiln binder sits by the door.";
  const rows = [
    ["a", "Kiln temperatures vary."], ["b", rawPassage], ["c", "Kiln deliveries go to courier@example.net."],
    ["d", originalMatch],
  ];
  for (const [id, content] of rows) assert.deepEqual(await f.archive(content, id), { archived: 1 });
  const facts = [
    await unmarkedFact("forget", "Kiln capacity is [REDACTED] shelves."),
    await passageFact(),
    await unmarkedFact("edit", originalMatch),
  ];
  for (const fact of facts) await f.addFact(fact);
  const fingerprintKey = await f.storage.keys.userKey(scope.owner);
  const text = await readTimeMaskedTextWithholding(scope, facts, async () => ({ fingerprintKey }),
    { allOrigins: true, legacyPassages: false });
  const expected = [];
  for (const [id, content] of rows) {
    const exact = await coreDigest(content);
    if (facts.some(fact => fact.text.digests.some(digest => digest.value === exact.value))) continue;
    const { withheld, plan } = await text.withAnchorPlan([content]);
    const passage = readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey, plan });
    if (!withheld && !passage([content])) expected.push(id);
  }
  assert.deepEqual(expected, ["a", "c"]);
  assert.deepEqual((await f.search()).segments.map(row => row.messageId).sort(), expected);
  const actual = [];
  let cursor = null;
  do {
    const result = await f.service.listRawMessages(scope, { limit: 1, cursor });
    actual.push(...result.items.map(row => row.messageId));
    cursor = result.nextCursor;
  } while (cursor !== null);
  assert.deepEqual(actual, expected);
});

test("Raw and Context reads share the masked key across eligible rows", async t => {
  const f = fixture();
  await f.archive("Kiln shelves hold mugs.", "shelves");
  await f.archive("Kiln glaze dries overnight.", "glaze");
  await f.addFact(await f.shingleFact("forget"));
  const key = t.mock.method(f.storage.keys, "userKey").mock;
  const contextSearch = () => f.read(tx => f.storage.contextRead.raw.search(tx, readSet, query, { limit: 10 }));
  const context = await contextSearch();
  assert.equal(context.turns.length, 2);
  assert.equal(key.callCount(), 1);
  key.resetCalls();
  assert.equal(await f.read(tx => f.storage.contextRead.raw.revalidate(tx, readSet, context.turns)), true);
  assert.equal(key.callCount(), 1);
  key.resetCalls();
  assert.equal((await f.search()).segments.length, 2);
  assert.equal(key.callCount(), 1);
});

test("public Raw read inputs cannot disable masking", async () => {
  const f = fixture();
  assert.deepEqual(await f.archive(rawText), { archived: 1 });
  await f.addFact(await f.shingleFact("forget"));
  const optOut = { maskedRead: false };
  for (const option of [optOut, { ...optOut }]) {
    const search = await f.read(tx => f.storage.raw.raw(tx, { ...readSet, ...option }, query, "search",
      { ...page, ...option }));
    assert.deepEqual(search.segments, []);
    const list = await f.read(tx => f.storage.raw.listRaw(tx, { ...readSet, ...option }, { ...page, ...option }));
    assert.deepEqual(list.items, []);
    await assert.rejects(f.service.listRawMessages(scope, { ...page, ...option }), { code: "invalid_input" });
  }
});
