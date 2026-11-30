import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { coreDigest, hostedV1Digest, fingerprintMemoryPassages, fingerprintUnkeyedMemoryPassages }
  from "../src/privacy/fingerprint.mjs";
import { prepareCoreText } from "../src/privacy/text.mjs";
import { createTextWithholding, createUnkeyedTextWithholding } from "../src/routing/index.mjs";

const scope = { owner: "fixture", namespace: null };
const sha256 = text => createHash("sha256").update(text).digest("hex");
const payloads = [
  ["Notes\n\nRead the tide table.", "Read the tide table.", "Notes"],
  ["Ｆｉｅｌｄ　ｎｏｔｅｓ\n\nΣ. A second sentence.", "A second sentence."],
  ["Notes\n\n" + "Watch the reeds. ".repeat(280), "Watch the reeds."],
  ["See https://example.org/test.\nBring a notebook.", "Bring a notebook."],
];

test("the synchronous keyless fingerprints preserve capture's digest evidence", async () => {
  for (const text of payloads.flat()) {
    const prepared = prepareCoreText(text);
    assert.deepEqual(fingerprintUnkeyedMemoryPassages(text, prepared, sha256),
      await fingerprintMemoryPassages(text, prepared, null));
  }
});

test("the synchronous payload screen agrees with capture on exact facts and legacy passage facts", async () => {
  const exact = { ...scope, kind: "text", mode: "exact", origin: "edit", actionId: "exact",
    text: { digests: [await coreDigest("NOTES  READ THE TIDE TABLE.")] } };
  const legacy = { ...scope, kind: "text", mode: "full", origin: "forget", actionId: "legacy",
    text: { digests: [await hostedV1Digest("Bring a notebook.")] } };
  const capture = await createTextWithholding(scope, [exact, legacy], async () => ({ fingerprintKey: null }), true);
  const synchronous = createUnkeyedTextWithholding(scope, [exact, legacy], sha256);
  const expected = [true, false, false, true];
  assert.deepEqual(await Promise.all(payloads.map(text => capture(text))), expected);
  assert.deepEqual(payloads.map(synchronous), expected);
});
