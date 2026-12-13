import assert from "node:assert/strict";
import test from "node:test";
import { coreDigest } from "../src/privacy/fingerprint.mjs";
import { prepareMaskedTextRead } from "../src/privacy/withholds.mjs";

const scope = { owner: "owner", namespace: null };
const raw = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";

test("invalid retained digester metadata makes the masked verdict unavailable", async t => {
  const facts = [{ ...scope, actionId: "masked", kind: "text", origin: "forget", mode: "exact",
    text: { digests: [await coreDigest(masked)], maskedSpans: 1 } }];
  let calls = 0;
  const valid = { alg: "hmac", keyId: "retained", label: "fixture",
    async mac() { calls++; return "a".repeat(64); } };
  async function evaluate(digester) {
    const read = await prepareMaskedTextRead(scope, facts,
      async () => ({ fingerprintKey: null, digesters: [digester] }), { legacyPassages: false });
    return (await read([raw])).outcome;
  }
  assert.equal(await evaluate(valid), "masked");
  assert.ok(calls > 0);
  for (const [field, value] of [["alg", ""], ["keyId", "x".repeat(65)], ["label", 43]]) {
    await t.test(field, async () => {
      calls = 0;
      assert.equal(await evaluate({ ...valid, [field]: value }), "unavailable");
      assert.equal(calls, 0);
    });
  }
});
