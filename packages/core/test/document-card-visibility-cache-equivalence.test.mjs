import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, legacyExactMac, passageShingles, userFingerprintKey } from "../src/index.mjs";
import { coreFingerprintLabels } from "../src/privacy/fingerprint.mjs";
import { createDocumentCardFingerprintCache, documentCardVisible, prepareDocumentCardVisibility } from "../src/routing/index.mjs";

const scope = { owner: "sample-owner", namespace: null };
const card = { id: "sample-card", scope, origin: "manual", sourceMessage: null, sourceMemories: [], title: null };
const memoryStates = new Map();
const visible = { visible: true, reason: null };
const withheld = { visible: false, reason: "text_withheld" };
const uncertain = { visible: false, reason: "uncertain" };

for (const kind of ["core", "legacy"]) {
  test(`${kind} prepared containment counts duplicate reference shingles at the threshold`, async () => {
    const legacy = kind === "legacy";
    const labels = legacy ? Object.freeze({
      keyIdDomain: "legacy-key", legacyExactPrefix: "legacy-exact:", shingleKeyPrefix: "legacy-shingles:",
    }) : coreFingerprintLabels;
    const key = await userFingerprintKey("synthetic fingerprint material", scope.owner, labels);
    const reference = "abcdefgh";
    const digest = legacy ? {
      alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, keyId: key.id,
      value: await legacyExactMac(reference, key, labels),
    } : await coreDigest(reference, key);
    const referenceShingles = await passageShingles(reference, key, labels);
    assert.equal(referenceShingles.length, 5);
    const matching = referenceShingles[0];
    const missing = referenceShingles[4];
    const cases = [
      // Duplicating a miss moves the 3/5 match below the cutoff.
      ["below (3/6)", "abcdef unrelated", [missing], visible],
      // Duplicating hits moves the 2/5 match to or above the cutoff.
      ["at (6/10)", "abcde unrelated", [...Array(4).fill(matching), missing], withheld],
      ["above (7/10)", "abcde unrelated", Array(5).fill(matching), withheld],
    ];
    const fingerprints = createDocumentCardFingerprintCache();
    for (const [label, body, duplicates, expected] of cases) {
      const textFacts = [{ ...scope, actionId: "forget", kind: "text", origin: "forget", mode: "full",
        text: { digests: [digest], keyId: key.id, shingles: [...referenceShingles, ...duplicates] } }];
      const request = { requestedScope: scope, textFacts, containmentThreshold: 0.6,
        ...(legacy ? { legacyFingerprint: { key, labels } } : { fingerprintKey: key }) };
      const prepared = prepareDocumentCardVisibility(request);
      for (const origin of ["manual", "import"]) {
        const input = { card: { ...card, origin, body }, memoryStates };
        for (const definiteOnly of [false, true]) {
          const ordinary = await documentCardVisible({ ...request, ...input }, { definiteOnly });
          assert.deepEqual(ordinary, expected, label);
          assert.deepEqual(await prepared.visible(input, { fingerprints, definiteOnly }), ordinary, label);
        }
      }
    }
  });
}

test("batch visibility handles an unreadable card origin inside the verdict guard", async () => {
  const request = { requestedScope: scope, textFacts: [] };
  const check = documentCardVisible.forRequest(request);
  for (const cardScope of [scope, { ...scope, owner: "other-owner" }]) {
    const input = { card: { ...card, scope: cardScope, body: "Sample text.",
      get origin() { throw new TypeError("Unreadable origin"); } }, memoryStates };
    const ordinary = await documentCardVisible({ ...request, ...input });
    assert.deepEqual(ordinary, cardScope === scope ? uncertain : { visible: false, reason: "scope_mismatch" });
    assert.deepEqual(await check(input), ordinary);
  }
});
