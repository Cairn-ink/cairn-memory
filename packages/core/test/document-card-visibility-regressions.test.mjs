import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, userFingerprintKey } from "../src/index.mjs";
import { coreFingerprintLabels } from "../src/privacy/fingerprint.mjs";
import { createDocumentCardFingerprintCache, documentCardVisible, prepareDocumentCardVisibility } from "../src/routing/index.mjs";

const scope = { owner: "sample-owner", namespace: null };
const body = "The spare inventory is on the top shelf.";
const cardInput = {
  card: { id: "sample-card", scope, origin: "manual", sourceMessage: null, sourceMemories: [], title: null, body },
  memoryStates: new Map(),
};
const visible = { visible: true, reason: null };
const withheld = { visible: false, reason: "text_withheld" };
const uncertain = { visible: false, reason: "uncertain" };
const fact = digest => ({ ...scope, actionId: "forget", kind: "text", origin: "forget", mode: "exact", text: { digests: [digest] } });

for (const mutation of ["append", "edit nested digest"]) {
  test(`prepared facts are isolated after ${mutation}`, async () => {
    const textFacts = mutation === "append" ? [] : [fact(await coreDigest("Unrelated."))];
    const matching = await coreDigest(body);
    const input = { ...cardInput, requestedScope: scope, textFacts };
    const prepared = prepareDocumentCardVisibility(input);
    assert.deepEqual(await documentCardVisible(input, { prepared }), visible);
    const immediate = prepareDocumentCardVisibility(input);
    if (mutation === "append") textFacts.push(fact(matching));
    else textFacts[0].text.digests[0].value = matching.value;
    for (const definiteOnly of [false, true]) {
      assert.deepEqual(await documentCardVisible(input, { definiteOnly }), withheld);
      // A caller passing the old option still gets the ordinary verdict for its current facts.
      assert.deepEqual(await documentCardVisible(input, { definiteOnly, prepared }), withheld);
      // The prepared API only uses card evidence, even if a JS caller passes extra fields.
      assert.deepEqual(await prepared.visible(input, { definiteOnly }), visible);
      assert.deepEqual(await immediate.visible(cardInput, { definiteOnly }), visible);
      assert.deepEqual(await prepareDocumentCardVisibility(input).visible(cardInput, { definiteOnly }), withheld);
    }
  });
}

test("a warm fingerprint cache observes lost signing usage", async () => {
  const fingerprintKey = await userFingerprintKey("synthetic fingerprint material", scope.owner, coreFingerprintLabels);
  const input = { ...cardInput, requestedScope: scope, fingerprintKey,
    textFacts: [fact(await coreDigest("Unrelated.", fingerprintKey))] };
  const fingerprints = createDocumentCardFingerprintCache();
  assert.deepEqual(await documentCardVisible(input, { fingerprints }), visible);
  fingerprintKey.signingKey.usages.length = 0;
  // Some runtimes return a copy of `usages`, so the key may still sign; the cache must match either way.
  const signs = await globalThis.crypto.subtle.sign(fingerprintKey.signingKey.algorithm.name,
    fingerprintKey.signingKey, new Uint8Array(1)).then(() => true, () => false);
  for (const definiteOnly of [false, true]) {
    const ordinary = await documentCardVisible(input, { definiteOnly });
    assert.deepEqual(ordinary, signs ? visible : uncertain);
    assert.deepEqual(await documentCardVisible(input, { definiteOnly, fingerprints }), ordinary);
  }
});

test("a warm fingerprint cache observes a replaced signing implementation", async t => {
  const fingerprintKey = await userFingerprintKey("synthetic fingerprint material", scope.owner, coreFingerprintLabels);
  const input = { ...cardInput, requestedScope: scope, fingerprintKey,
    textFacts: [fact(await coreDigest("Unrelated.", fingerprintKey))] };
  const fingerprints = createDocumentCardFingerprintCache();
  assert.deepEqual(await documentCardVisible(input, { fingerprints }), visible);
  t.mock.method(crypto.subtle, "sign", async () => { throw new Error("Signing unavailable"); });
  assert.deepEqual(await documentCardVisible(input), uncertain);
  assert.deepEqual(await documentCardVisible(input, { fingerprints }), uncertain);
});

test("prepared legacy evidence checks signing capability at evaluation", async () => {
  const labels = Object.freeze({
    keyIdDomain: "legacy-key", legacyExactPrefix: "legacy-exact:", shingleKeyPrefix: "legacy-shingles:",
  });
  const key = await userFingerprintKey("synthetic fingerprint material", scope.owner, labels);
  const request = { requestedScope: scope, legacyFingerprint: { key, labels }, textFacts: [] };
  const input = { ...cardInput, ...request };
  const prepared = prepareDocumentCardVisibility(request);
  assert.deepEqual(await documentCardVisible(input, { prepared }), visible);
  key.signingKey.usages.length = 0;
  assert.deepEqual(await documentCardVisible(input), uncertain);
  assert.deepEqual(await documentCardVisible(input, { prepared }), uncertain);
  assert.deepEqual(await prepared.visible(cardInput), uncertain);
});
