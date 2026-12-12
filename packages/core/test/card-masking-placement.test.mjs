import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreError, placePendingCards, placePendingCardsBatch } from "../src/index.mjs";
import { coreDigest, hostedV1Digest, coreFingerprintLabels, userFingerprintKey } from "../src/privacy/fingerprint.mjs";
import { readTimePassageWithholding } from "../src/privacy/legacy-passages.mjs";
import { buildDocumentCard, documentCardVisible, visibleDocumentCardRows } from "../src/routing/index.mjs";

const scope = { owner: "owner", namespace: null };
const raw = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";
const overflow = raw + Array.from({ length: 95 }, (_, i) => ` Order ${4100 + i} is $24.50.`).join("");
const keyless = async () => ({ fingerprintKey: null });
const guard = { cardId: "card", contentHash: "body-hash" };
const proposal = { items: [{ cardId: guard.cardId, parentIds: [] }] };
const ref = { type: "card", id: guard.cardId, namespace: null };

async function fact(text = masked, digester = coreDigest) {
  return { ...scope, kind: "text", origin: "edit", mode: "exact", actionId: "text-fact",
    text: { digests: [await digester(text)], maskedSpans: 1 } };
}

function fixture(body = raw) {
  const card = { id: guard.cardId, contentHash: guard.contentHash, scope, origin: "manual",
    title: "Kiln notes", body, sourceMessage: null, sourceMemories: [] };
  const input = { card, requestedScope: scope, textFacts: [], memoryStates: new Map(), maskedTextKeys: keyless };
  const receipts = [], writes = [];
  let race = false;
  const run = async (classify = async () => proposal) => placePendingCardsBatch({ ...options, classify });
  const options = {
    scope, uow: { run: async (_owner, mode, fn) => fn(mode) },
    documentCards: {
      async get() { return (await documentCardVisible(input)).visible ? card : null; },
      async visibilityInputs() { return [input]; },
      async hasMaskedCardFacts() { return input.textFacts.some(({ text }) => text.maskedSpans > 0); },
    },
    fence: { async assertVisible(_tx, _scope, refs) { return (await documentCardVisible(input)).visible ? refs : []; } },
    placement: {
      async catalog() { return { items: [], exhausted: true, indexRevision: 1 }; },
      async pendingCards() { return receipts.length || writes.length ? [] : [guard]; },
      async markCardsFailed(_tx, _scope, ids, code) { receipts.push({ ids, code }); },
      async applyCardPlacement() {
        if (race) throw new CoreError("revision_conflict");
        writes.push(guard.cardId);
        return { placed: [{ cardId: guard.cardId, topicIds: [] }], createdTopics: [] };
      },
    },
  };
  return { options, run, input, receipts, writes, race: () => { race = true; } };
}

async function assertIdle(f) {
  let calls = 0;
  assert.deepEqual(await placePendingCards({
    ...f.options,
    gate: { async assertOpen() {} },
    model: { contextWindow: 8192, countTokens: () => 1, async call() {
      calls++;
      return { items: [{ memoryId: "m0", parentIds: [] }] };
    } },
  }), { status: "idle" });
  assert.deepEqual([calls, f.writes, f.receipts], [0, [], []]);
  assert.deepEqual(await f.options.placement.pendingCards(), [guard]);
}

test("masked-only authored cards stay pending and retain the original text reason", async () => {
  const f = fixture();
  f.input.textFacts = [await fact()];
  const verdict = await documentCardVisible(f.input);
  assert.equal(verdict.disposition, "masked-only");
  assert.equal(verdict.reason, (await documentCardVisible({ ...f.input, card: { ...f.input.card, body: masked } })).reason);
  assert.equal((await documentCardVisible(f.input, { definiteOnly: true })).visible, true);
  assert.deepEqual(await visibleDocumentCardRows([{ ref }], () => f.input), { rows: [], drops: { text_withheld: 1 } });
  await assertIdle(f);
});

test("the authored SHA lane includes edit facts and matches a masked sentence run", async () => {
  const tail = " The handbook stays by the window.".repeat(18);
  const f = fixture(`Opening. ${raw}${tail} Closing.`);
  f.input.textFacts = [await fact(masked + tail, hostedV1Digest)];
  assert.equal((await documentCardVisible(f.input)).disposition, "masked-only");
  await assertIdle(f);
});

for (const [name, body, badReader] of [
  ["unreadable key", "The kiln is cool.", async () => { throw new Error("Cannot read key"); }],
  ["keyless work cap", overflow, keyless],
  ["comparison throws", raw, async () => ({ fingerprintKey: { id: "a".repeat(16), signingKey: {} } })],
]) {
  test(`${name} leaves the card pending until the mask lane is available`, async () => {
    const f = fixture(body);
    f.input.textFacts = [await fact("An unrelated [REDACTED] contact.")];
    f.input.maskedTextKeys = badReader;
    const verdict = await documentCardVisible(f.input);
    assert.equal(verdict.disposition, "unavailable");
    assert.equal(verdict.reason, "text_withheld");
    assert.deepEqual(await visibleDocumentCardRows([{ ref }], () => f.input), { rows: [], drops: { text_withheld: 1 } });
    await assertIdle(f);
    const fingerprintKey = await userFingerprintKey("test signing key", scope.owner, coreFingerprintLabels);
    f.input.maskedTextKeys = async () => ({ fingerprintKey });
    assert.equal((await f.run()).status, "applied");
    assert.deepEqual(f.writes, [guard.cardId]);
    assert.deepEqual(f.receipts, []);
  });
}

test("original exclusion wins and still gets the existing receipt", async () => {
  const f = fixture();
  f.input.textFacts = [{ ...await fact(raw), text: { digests: [await coreDigest(raw)] } }];
  f.input.maskedTextKeys = async () => assert.fail("Original exclusion must finish before masking");
  // A legacy store can expose the stored card even though the fence rejects it.
  f.options.documentCards.get = async () => f.input.card;
  assert.deepEqual(await f.run(async () => assert.fail("An original hide cannot be classified")), { status: "idle" });
  assert.deepEqual(f.receipts, [{ ids: [guard.cardId], code: "source_excluded" }]);
});

test("an unreadable key used by the original lane keeps the original verdict", async () => {
  const f = fixture();
  const fingerprintKey = await userFingerprintKey("test signing key", scope.owner, coreFingerprintLabels);
  f.input.textFacts = [await fact(masked, text => coreDigest(text, fingerprintKey))];
  f.input.maskedTextKeys = async () => assert.fail("Original exclusion must finish before masking");
  const verdict = await documentCardVisible(f.input);
  assert.equal(verdict.visible, false);
  assert.equal(verdict.disposition, "original-hidden");
});

for (const phase of ["freshness", "apply"]) {
  test(`a new mask match at ${phase} leaves no failure receipt or proposal outcome`, async () => {
    const f = fixture();
    const result = await f.run(async (_snapshot, _catalog, { validateFresh }) => {
      f.input.textFacts = [await fact()];
      if (phase === "freshness") await validateFresh();
      else f.race();
      return proposal;
    });
    assert.deepEqual(result, { status: "idle" });
    assert.deepEqual([f.receipts, f.writes], [[], []]);
    assert.deepEqual(await f.options.placement.pendingCards(), [guard]);
  });
}

test("an unmarked scope does zero masked key work", async () => {
  const f = fixture();
  let calls = 0;
  f.input.maskedTextKeys = async () => { calls++; return keyless(); };
  assert.equal((await f.run()).status, "applied");
  assert.equal(calls, 0);
});

test("router card text masking uses the original source-withheld reason", async () => {
  const f = fixture();
  const source = { client: "fixture", sessionId: "session", messageId: "turn" };
  const { card } = await buildDocumentCard({ id: source.messageId, role: "user", content: raw }, {
    scope, client: source.client, canonicalSessionKey: source.sessionId,
  });
  f.input.card = { ...card, scope, origin: "router", sourceMessage: source, sourceMemories: [],
    body: raw, canonicalSessionKey: source.sessionId };
  f.input.sourceWithheld = false;
  f.input.textFacts = [await fact()];
  const original = await documentCardVisible({ ...f.input, sourceWithheld: true });
  const maskedVerdict = await documentCardVisible(f.input);
  assert.equal(maskedVerdict.disposition, "masked-only");
  assert.equal(original.reason, "source_withheld");
  assert.equal(maskedVerdict.reason, original.reason);
});

test("allOrigins cannot widen the forget-only passage reader", async () => {
  const edit = await fact(masked, hostedV1Digest);
  const forgetText = "The shed key hangs beside the door.";
  const forget = { ...await fact(forgetText, hostedV1Digest), origin: "forget" };
  const read = readTimePassageWithholding(scope, [forget, edit], { allOrigins: true });
  assert.equal(read(forgetText), true);
  assert.equal(read(masked), false);
  assert.equal(read(raw), false);
});

test("a legacy visibility store records an original exclusion without a supplementary read", async () => {
  const f = fixture();
  delete f.input.maskedTextKeys;
  delete f.options.documentCards.hasMaskedCardFacts;
  f.options.documentCards.get = async () => f.input.card;
  f.options.fence.assertVisible = async () => [];
  let calls = 0;
  f.options.documentCards.visibilityInputs = async () => {
    calls++;
    assert.fail("Original-only evidence should never be requested for an unfenced card");
  };
  assert.deepEqual(await f.run(), { status: "idle" });
  assert.deepEqual(f.receipts, [{ ids: [guard.cardId], code: "source_excluded" }]);
  assert.equal(calls, 0);
});

test("a non-CoreError escapes even after a transient freshness conflict", async () => {
  const f = fixture();
  const unexpected = new TypeError("Classifier failed");
  await assert.rejects(f.run(async (_snapshot, _catalog, { validateFresh }) => {
    f.input.textFacts = [await fact()];
    await assert.rejects(validateFresh(), { code: "revision_conflict" });
    throw unexpected;
  }), error => error === unexpected);
  assert.deepEqual([f.receipts, f.writes], [[], []]);
});

test("a transient freshness conflict protects the receipt for another newly excluded card", async () => {
  const f = fixture();
  const second = { ...f.input, card: { ...f.input.card, id: "second", body: "Original hold." } };
  const inputs = new Map([[guard.cardId, f.input], [second.card.id, second]]);
  f.options.placement.pendingCards = async () => [guard, { ...guard, cardId: second.card.id }];
  f.options.documentCards.get = async (_tx, _scope, id) => inputs.get(id).card;
  f.options.documentCards.visibilityInputs = async (_tx, _scope, refs) => refs.map(({ id }) => inputs.get(id));
  f.options.fence.assertVisible = async (_tx, _scope, refs) =>
    (await Promise.all(refs.map(async ref => (await documentCardVisible(inputs.get(ref.id))).visible ? ref : null))).filter(Boolean);
  let receipts = 0;
  f.options.placement.markCardsFailed = async (_tx, _scope, ids, code) => {
    assert.deepEqual([ids, code], [[second.card.id], "source_excluded"]);
    receipts++;
    throw new Error("Receipt write failed");
  };
  assert.deepEqual(await f.run(async (_snapshot, _catalog, { validateFresh }) => {
    f.input.textFacts = [await fact()];
    second.textFacts = [{ ...await fact(second.card.body), text: { digests: [await coreDigest(second.card.body)] } }];
    await validateFresh();
  }), { status: "idle" });
  assert.equal(receipts, 1);
  assert.deepEqual(f.writes, []);
});

test("a model error remains a failure when the card becomes masked while the model ran", async () => {
  const f = fixture();
  assert.deepEqual(await f.run(async () => {
    f.input.textFacts = [await fact()];
    throw new CoreError("model_timeout");
  }), { status: "failed", error: { code: "model_timeout", retryable: false } });
  assert.deepEqual([f.receipts, f.writes], [[], []]);
});
