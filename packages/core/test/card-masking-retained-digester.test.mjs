import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, coreFingerprintLabels, userFingerprintKey } from "../src/privacy/fingerprint.mjs";
import { prepareMaskedTextRead } from "../src/privacy/withholds.mjs";
import { documentCardVisible } from "../src/routing/visibility.mjs";

const scope = { owner: "owner", namespace: null };
const raw = "The kiln phone is 202-555-0143.";
const masked = "The kiln phone is [REDACTED].";

test("a retained signer failure makes a masked text comparison unavailable", async t => {
  const active = await userFingerprintKey("active key", scope.owner, coreFingerprintLabels);
  const retained = await userFingerprintKey("retained key", scope.owner, coreFingerprintLabels);
  const alias = await coreDigest(masked, retained);
  const textFacts = [
    { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "retained-fact",
      text: { digests: [await coreDigest("An unrelated kiln spelling."), alias], maskedSpans: 1 } },
    { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "active-fact",
      text: { digests: [await coreDigest("The glaze room code is [REDACTED].", active)], maskedSpans: 1 } },
  ];
  const card = { id: "kiln-card", scope, origin: "manual", title: "Kiln", body: raw,
    sourceMessage: null, sourceMemories: [] };
  const sign = async text => Buffer.from(await crypto.subtle.sign("HMAC", retained.signingKey,
    new TextEncoder().encode(text))).toString("hex");
  const request = { requestedScope: scope, textFacts, fingerprintKey: active };
  const loadKeys = mac => async () => ({
    fingerprintKey: active, digesters: [{ alg: "hmac", label: "core", keyId: retained.id, mac }],
  });

  await t.test("a working retained key hides the matching card and allows a miss", async () => {
    const maskedTextKeys = loadKeys(sign);
    const check = documentCardVisible.maskedForRequest({ ...request, maskedTextKeys });
    assert.equal(await check(card), "masked-only");
    const input = { ...request, card, maskedTextKeys };
    assert.equal((await documentCardVisible(input)).visible, false);
    const unrelated = { ...card, body: "The kiln desk is 202-555-0198." };
    assert.equal(await check(unrelated), undefined);
    assert.equal((await documentCardVisible({ ...input, card: unrelated })).visible, true);
  });

  for (const [failure, fail] of [
    ["rejects", async () => { throw new Error("Retained signer unavailable"); }],
    ["returns an invalid MAC", async () => "invalid"],
  ]) {
    await t.test(`the retained signer ${failure} for the masked spelling`, async () => {
      let attempts = 0;
      const maskedTextKeys = loadKeys(async text => {
        if (text !== masked.toLowerCase()) return sign(text);
        attempts++;
        return fail();
      });
      const check = documentCardVisible.maskedForRequest({ ...request, maskedTextKeys });
      const disposition = await check(card);
      assert.ok(attempts > 0);
      assert.equal(disposition, "unavailable");
      const verdict = await documentCardVisible({ ...request, card, maskedTextKeys });
      assert.equal(verdict.visible, false);
      assert.equal(verdict.disposition, "unavailable");
      const read = await prepareMaskedTextRead(scope, textFacts, maskedTextKeys, { legacyPassages: false });
      assert.equal((await read([raw])).outcome, "unavailable");
    });
  }
});
