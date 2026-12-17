import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";
import { factBlocksIncoming } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { fingerprintMemoryPassages } from "../../core/src/privacy/fingerprint.mjs";

const scope = { owner: "test-owner", namespace: null };
const selection = { client: "test-client", sessionId: "test-session", eventId: "test-event" };
const forgotten = "The orchard has a cedar gate and a path lined with rosemary";
const containing = `At the trailhead, ${forgotten} next to the creek.`;
const sibling = "Copper conducts electricity.";

for (const forget of [true, false]) {
  test(`exact-only snapshot delivers ${forget ? "only the unrelated sibling" : "both outputs without a forget"}`, async () => {
    const storage = createMemoryAdapter({ capabilities: { fingerprintKey: true, shingleSuppression: true } });
    if (forget) {
      const key = await storage.keys.userKey(scope.owner);
      assert.ok(key);
      const [text] = await fingerprintMemoryPassages(forgotten, forgotten, key);
      await storage.harness.seedFact(scope.owner, {
        ...scope, actionId: "test-forget", kind: "text", mode: "full", origin: "forget", text,
      });
    }
    // Reproduce the old exact-only projection while leaving live reads intact.
    const { snapshot } = storage.suppressions;
    let dropped = false;
    storage.suppressions.snapshot = async (tx, target, candidates) => {
      const result = await snapshot(tx, target, candidates);
      if (!candidates.passages) return result;
      const incoming = { scope: target, passages: candidates.passages };
      const passages = result.passages.filter(fact =>
        factBlocksIncoming(fact, incoming, { mode: "capture", rowShingles: false }) !== false);
      if (passages.length < result.passages.length) dropped = true;
      return { ...result, passages };
    };
    const batches = [];
    const service = createMemoryService({
      storage, config: {}, tokens: { countTokens: () => 1 }, gate: { assertOpen() {} },
      clock: {
        nowMs: () => 100, monotonicMs: () => 100,
        sha256Hex: text => createHash("sha256").update(text).digest("hex"),
        hmacHex: () => assert.fail("Capture uses the owner fingerprint key"),
      },
      model: {
        model: "test", contextWindow: 16_384, countTokens: () => 1,
        async call() {
          return { items: [containing, sibling].map(content =>
            ({ kind: "fact", content, confidence: 0.9, sourceIndices: [0] })) };
        },
      },
      embedder: { model: "test", dimensions: 1, async embed(inputs) {
        batches.push([...inputs]);
        return inputs.map(() => Float32Array.of(1));
      } },
    });
    const messages = [{ id: "source", role: "user", content: sibling, occurredAtMs: 10 }];
    assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages }), { status: "accepted" });
    const result = await service.runCapture(scope, selection);
    assert.equal(result.status, "done");
    assert.equal(dropped, forget);
    const expected = forget ? [sibling] : [containing, sibling];
    assert.deepEqual(batches, [expected.map(text => text.toLowerCase())]);
    const [{ rows }] = await storage.harness.dump();
    assert.deepEqual(rows.map(({ row }) => row.text).sort(), [...expected].sort());
    assert.deepEqual(result.result.memories.map(({ id }) => id).sort(), rows.map(({ row }) => row.id).sort());
  });
}
