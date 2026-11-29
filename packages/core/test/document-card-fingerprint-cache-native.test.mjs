import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, legacyExactMac, userFingerprintKey } from "../src/index.mjs";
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
const material = "synthetic fingerprint material";
const legacyLabels = Object.freeze({
  keyIdDomain: "legacy-key", legacyExactPrefix: "legacy-exact:", shingleKeyPrefix: "legacy-shingles:",
});

for (const kind of ["core", "legacy"]) {
  const legacy = kind === "legacy";
  const labels = legacy ? legacyLabels : coreFingerprintLabels;
  const warmLimit = legacy ? 2 : 1; // Legacy also validates its signing key at evaluation.

  async function fixture() {
    const key = await userFingerprintKey(material, scope.owner, labels);
    const alternate = await userFingerprintKey(material, "alternate-owner", labels);
    assert.equal(alternate.id, key.id);
    assert.notEqual(alternate.signingKey, key.signingKey);
    const digest = legacy ? {
      alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, keyId: alternate.id,
      value: await legacyExactMac(body, alternate, labels),
    } : await coreDigest(body, alternate);
    const textFacts = [{ ...scope, actionId: "forget", kind: "text", origin: "forget", mode: "exact",
      text: { digests: [digest] } }];
    const request = key => ({ requestedScope: scope, textFacts,
      ...(legacy ? { legacyFingerprint: { key, labels } } : { fingerprintKey: key }) });
    return { key, alternate, request };
  }

  test(`${kind} native key reuses fingerprints across listings`, async t => {
    const { key, request } = await fixture();
    const ordinary = await documentCardVisible({ ...cardInput, ...request(key) });
    assert.deepEqual(ordinary, visible);
    const sign = crypto.subtle.sign;
    const mock = t.mock.method(crypto.subtle, "sign", function (...args) { return sign.apply(this, args); });
    const fingerprints = createDocumentCardFingerprintCache();
    const check = () => prepareDocumentCardVisibility(request(key)).visible(cardInput, { fingerprints });
    assert.deepEqual(await check(), ordinary);
    const coldCalls = mock.mock.callCount();
    assert(coldCalls > warmLimit, `Cold signing calls: ${coldCalls}`);
    assert.deepEqual(await check(), ordinary);
    const warmCalls = mock.mock.callCount() - coldCalls;
    t.diagnostic(`HMAC calls: cold ${coldCalls}, warm ${warmCalls}`);
    assert(warmCalls <= warmLimit, `Warm signing calls: ${warmCalls}`);
  });

  test(`${kind} native key misses when the signer returns a different MAC`, async t => {
    const { key, alternate, request } = await fixture();
    const input = { ...cardInput, ...request(key) };
    const fingerprints = createDocumentCardFingerprintCache();
    assert.deepEqual(await documentCardVisible(input, { fingerprints }), visible);
    const sign = crypto.subtle.sign;
    t.mock.method(crypto.subtle, "sign", function (algorithm, signingKey, data) {
      return sign.call(this, algorithm, signingKey === key.signingKey ? alternate.signingKey : signingKey, data);
    });
    for (const definiteOnly of [false, true]) {
      const ordinary = await documentCardVisible(input, { definiteOnly });
      assert.deepEqual(ordinary, withheld);
      assert.deepEqual(await documentCardVisible(input, { fingerprints, definiteOnly }), ordinary);
    }
  });

  test(`${kind} native key misses for a different signing key with the same ID and MAC`, async t => {
    const { key, request } = await fixture();
    const reimported = await userFingerprintKey(material, scope.owner, labels);
    assert.equal(reimported.id, key.id);
    assert.notEqual(reimported.signingKey, key.signingKey);
    const probe = new Uint8Array(0);
    assert.deepEqual(await crypto.subtle.sign("HMAC", reimported.signingKey, probe),
      await crypto.subtle.sign("HMAC", key.signingKey, probe));
    const fingerprints = createDocumentCardFingerprintCache();
    assert.deepEqual(await documentCardVisible({ ...cardInput, ...request(key) }, { fingerprints }), visible);
    const input = { ...cardInput, ...request(reimported) };
    const ordinary = await documentCardVisible(input);
    assert.deepEqual(ordinary, visible);
    const sign = crypto.subtle.sign;
    const mock = t.mock.method(crypto.subtle, "sign", function (...args) { return sign.apply(this, args); });
    assert.deepEqual(await documentCardVisible(input, { fingerprints }), ordinary);
    assert(mock.mock.callCount() > warmLimit, "Distinct signing key should re-fingerprint");
  });
}
