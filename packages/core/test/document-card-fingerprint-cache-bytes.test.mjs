import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, legacyExactMac, passageShingles, userFingerprintKey } from "../src/index.mjs";
import { coreFingerprintLabels } from "../src/privacy/fingerprint.mjs";
import * as visibility from "../src/routing/visibility.mjs";
import {
  cardInput, classes, legacyLabels, scope, syntheticBody,
} from "../../../tools/testing/fixtures/document-card-fingerprint-cache.mjs";

const { createDocumentCardFingerprintCache, documentCardVisible, prepareDocumentCardVisibility } = visibility;
const inspect = cache => visibility.inspectDocumentCardFingerprintCache?.(cache);
const visible = { visible: true, reason: null };
const withheld = { visible: false, reason: "text_withheld" };
const uncertain = { visible: false, reason: "uncertain" };
const expectedVisible = "An unrelated sample text used to prepare a nonmatching text fact.";

const exactFact = (digest, mode = "exact") => ({
  ...scope, actionId: "forget", kind: "text", origin: "forget", mode, text: { digests: [digest] },
});

async function legacyFixture() {
  const key = await userFingerprintKey("synthetic test material", scope.owner, legacyLabels);
  const digest = async body => ({ alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, keyId: key.id,
    value: await legacyExactMac(body, key, legacyLabels) });
  const request = (...textFacts) => ({ requestedScope: scope, textFacts, legacyFingerprint: { key, labels: legacyLabels } });
  return { key, digest, request };
}

test("maxBytes follows the positive safe-integer validation of maxEntries", () => {
  for (const value of [null, false, "16", 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 16n]) {
    assert.throws(() => createDocumentCardFingerprintCache({ maxBytes: value }), { code: "invalid_input" });
  }
  for (const maxBytes of [undefined, 1, Number.MAX_SAFE_INTEGER]) {
    assert.doesNotThrow(() => createDocumentCardFingerprintCache({ maxBytes }));
  }
});

test("entry accounting includes every spelling and charges shared array backings once", () => {
  const digest = { alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, value: "a".repeat(64), keyId: "b".repeat(16) };
  const digests = [digest];
  const shingles = ["c".repeat(64), "d".repeat(64)];
  const first = { digests, shingles, keyId: digest.keyId };
  const second = { digests, shingles, keyId: digest.keyId };
  const estimate = visibility.estimateDocumentCardFingerprintEntryBytes;
  assert.equal(typeof estimate, "function");
  const size = passages => estimate("entry", "e".repeat(64), passages);
  assert.equal(size([first]), 512 + 74 + 192 + 280 + 128 + 96 + 280 + 128 + 192 + 96 + 304 + 384);
  assert.equal(size([first, second]) - size([first]), 24 + 128 + 96);
  assert.equal(size([first, { ...second, digests: [{ ...digest }], shingles: [...shingles] }]) - size([first, second]),
    280 + 128 + 192 + 96 + 304);
  assert.equal(size([first, { ...second, shingles: [shingles[0], "f".repeat(64)] }]) - size([first, second]),
    304 + 192);
});

test("byte-limited sequential scans keep earlier admissions and honor maxEntries", async t => {
  const { request, digest } = await legacyFixture();
  const prepared = prepareDocumentCardVisibility(request(exactFact(await digest(expectedVisible))));
  const inputs = Array.from({ length: 10 }, (_, i) => cardInput(syntheticBody("cjk", i, 256)));
  const sign = crypto.subtle.sign;
  const signing = t.mock.method(crypto.subtle, "sign", function (...args) { return sign.apply(this, args); });
  const maxBytes = 245_000;
  const fingerprints = createDocumentCardFingerprintCache({ maxBytes, maxEntries: 100 });
  const scan = async () => {
    const hits = [];
    for (const [index, input] of inputs.entries()) {
      const before = signing.mock.callCount();
      assert.deepEqual(await prepared.visible(input, { fingerprints }), visible);
      if (signing.mock.callCount() - before <= 2) hits.push(index);
      assert((inspect(fingerprints)?.estimatedBytes ?? 0) <= maxBytes);
      signing.mock.resetCalls();
    }
    return hits;
  };
  assert.deepEqual(await scan(), []);
  for (let pass = 0; pass < 3; pass++) assert.deepEqual(await scan(), [0, 1, 2, 3]);
  assert.equal(inspect(fingerprints).entries, 4);

  const one = createDocumentCardFingerprintCache({ maxEntries: 1 });
  for (const input of inputs) assert.deepEqual(await prepared.visible(input, { fingerprints: one }), visible);
  assert.equal(inspect(one).entries, 1);
  signing.mock.resetCalls();
  assert.deepEqual(await prepared.visible(inputs[0], { fingerprints: one }), visible);
  assert.equal(signing.mock.callCount(), 2);
});

test("worst-case fingerprints above a quarter of the budget use the ordinary path", async t => {
  const { request, digest } = await legacyFixture();
  const body = syntheticBody("expanding-four-tokens", 0);
  const input = { ...cardInput(body), ...request(exactFact(await digest(expectedVisible))) };
  assert.deepEqual(await documentCardVisible(input), visible);
  const maxBytes = 4 * 1024 * 1024;
  const cap = maxBytes / 4;
  const oversized = createDocumentCardFingerprintCache({ maxBytes });
  const reference = createDocumentCardFingerprintCache({ maxBytes: 128 * 1024 * 1024 });
  assert.deepEqual(await documentCardVisible(input, { fingerprints: reference }), visible);
  const sign = crypto.subtle.sign;
  let signCalls = 0;
  t.mock.method(crypto.subtle, "sign", function (...args) { signCalls++; return sign.apply(this, args); });
  for (let pass = 0; pass < 2; pass++) {
    signCalls = 0;
    assert.deepEqual(await documentCardVisible(input, { fingerprints: oversized }), visible);
    assert(signCalls > 2, "oversized entry must be recomputed");
    assert((inspect(oversized)?.estimatedBytes ?? 0) <= maxBytes);
  }
  assert.deepEqual(inspect(oversized), { entries: 0, estimatedBytes: 0 });
  const entryBytes = inspect(reference).estimatedBytes;
  assert(entryBytes > cap);

  const largerBudget = Math.ceil(entryBytes * 4.25);
  const bounded = createDocumentCardFingerprintCache({ maxBytes: largerBudget });
  await documentCardVisible(input, { fingerprints: bounded });
  for (let index = 1; index < 5; index++) {
    const next = { ...input, ...cardInput(syntheticBody("expanding-four-tokens", index)) };
    assert.deepEqual(await documentCardVisible(next, { fingerprints: bounded }), visible);
    assert(inspect(bounded).estimatedBytes <= largerBudget);
  }
  assert.equal(inspect(bounded).entries, 4);
});

test("cached visibility matches ordinary visibility across classes, including fail-closed and erasure", async () => {
  const { key, request, digest } = await legacyFixture();
  const fingerprints = createDocumentCardFingerprintCache({ maxBytes: 4 * 1024 * 1024 });
  const otherDigest = await digest(expectedVisible);
  const failClosed = exactFact(otherDigest);
  const coreKey = await userFingerprintKey("synthetic test material", scope.owner, coreFingerprintLabels);
  for (const contentClass of classes) {
    const body = syntheticBody(contentClass, 0, 384);
    const input = cardInput(body);
    const coreExact = exactFact(await coreDigest(body, coreKey));
    const prefix = body.slice(0, 32);
    const full = exactFact(await digest(prefix), "full");
    full.text.keyId = key.id;
    full.text.shingles = await passageShingles(prefix, key, legacyLabels);
    const cases = [
      [request(exactFact(otherDigest)), false, visible],
      [request(full), false, withheld],
      [{ requestedScope: scope, textFacts: [failClosed] }, false, withheld],
      [{ requestedScope: scope, textFacts: [failClosed] }, true, uncertain],
      [{ requestedScope: scope, textFacts: [failClosed, coreExact], fingerprintKey: coreKey }, true, withheld],
    ];
    const preparedCases = cases.map(([request, definiteOnly, expected]) => ({
      request, definiteOnly, expected, prepared: prepareDocumentCardVisibility(request),
    }));
    for (let pass = 0; pass < 3; pass++) {
      for (const { request, definiteOnly, expected, prepared } of preparedCases) {
        const ordinary = await documentCardVisible({ ...input, ...request }, { definiteOnly });
        assert.deepEqual(ordinary, expected, contentClass);
        assert.deepEqual(await prepared.visible(input, { fingerprints, definiteOnly }), ordinary, contentClass);
      }
    }
  }
  assert(inspect(fingerprints)?.estimatedBytes > 0);
});
