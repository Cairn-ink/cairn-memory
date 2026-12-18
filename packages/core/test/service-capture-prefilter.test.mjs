import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { allDigests, coreFingerprintLabels, fingerprintLegacyCapture } from "../src/privacy/fingerprint.mjs";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

const selection = { client: "client", sessionId: "fresh-session", eventId: "event" };
const forgotten = "The lantern is stored beneath the western staircase.";
const containing = "A note from the caretaker: " + forgotten + " Please leave it there.";
const unrelated = "Log small purchases in the blue notebook.";
const message = (id, content, occurredAtMs) => ({ id, role: "user", content, occurredAtMs });
const messages = [message("unrelated", unrelated, 20)];
const modelOutput = () => ({ items: [containing, unrelated].map(content => ({
  content, kind: "fact", confidence: 0.9, sourceIndices: [0],
})) });

async function setup() {
  const fake = serviceFake({ writes: true, capture: true, rawArchive: true, forgetting: {}, compliantCapturePrefilter: false });
  const key = await fake.storage.keys.userKey(scope.owner);
  const { shingles } = await fingerprintLegacyCapture(forgotten, key, coreFingerprintLabels);
  const fact = { ...scope, kind: "text", mode: "full", origin: "forget", actionId: "forget-lantern",
    text: { digests: await allDigests(forgotten, key), shingles, keyId: key.id } };
  // Let the service's snapshot path make the text decision even if source eligibility allows every position.
  fake.hooks.eligible = rows => rows.map((_, index) => index);
  const seedForgotten = () => fake.seedFact(fact);
  const service = createMemoryService(fake.deps);
  return { ...fake, service, seedForgotten };
}


for (const forget of [true, false]) {
  test("noncompliant capture prefilter " + (forget ? "delivers only the sibling" : "delivers both without a forget"), async () => {
    const { service, hooks, mutations, calls, seedForgotten } = await setup();
    assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages }), { status: "accepted" });
    if (forget) seedForgotten();
    hooks.model = modelOutput;
    const result = await service.runCapture(scope, selection);
    assert.equal(result.status, "done");
    const batches = calls.filter(([method]) => method === "embed").map(call => call[1]);
    const items = mutations.find(({ method }) => method === "capture.finish").args[1];
    const expected = forget ? [unrelated] : [containing, unrelated];
    assert.deepEqual(batches, [expected.map(text => text.toLowerCase())]);
    assert.deepEqual(items.map(item => item.content), expected);
    assert.deepEqual(items.map(item => item.receipts.map(receipt => receipt.messageId)), expected.map(() => ["unrelated"]));
    for (const payload of [batches, items]) {
      const serialized = JSON.stringify(payload).toLowerCase();
      assert.equal(serialized.includes(forgotten.toLowerCase()), !forget);
      assert.ok(serialized.includes(unrelated.toLowerCase()));
    }
  });
}
