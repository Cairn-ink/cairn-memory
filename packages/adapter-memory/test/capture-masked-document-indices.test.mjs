import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { maskMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

test("a document candidate keeps its attribution when dispatch removes the preceding masked message", async () => {
  const scope = { owner: "owner", namespace: null };
  const event = { client: "client", sessionId: "session", eventId: "event" };
  const masked = { id: "contact", role: "user", content: "The kiln contact is fixture@example.net.", occurredAtMs: 1 };
  const instruction = "Keep the garden gate closed after bringing in the tools.";
  const document = { id: "guide", role: "user", content: instruction, occurredAtMs: 2 };
  const storage = createMemoryAdapter({
    now: () => 3,
    capabilities: { rawArchive: true, documentCards: true, fingerprintKey: false, embeddingRequiredOnInsert: false },
  });
  const fact = { ...scope, origin: "forget", kind: "text", mode: "exact", actionId: "forget-contact",
    text: { digests: [await hostedV1Digest(maskMemoryText(masked.content))], maskedSpans: 1 } };
  const calls = [], diagnostics = [];
  const service = createMemoryService({
    storage,
    config: { documentCards: { enabled: true }, explicitWindowFence: { enabled: false } },
    clock: { nowMs: () => 3, monotonicMs: () => performance.now(), sha256Hex,
      hmacHex() { assert.fail("Unexpected keyed hash"); } },
    gate: { async assertOpen(_owner, phase) {
      if (phase === "dispatch") {
        await storage.uow.run(scope.owner, { pauseLock: true }, async tx =>
          storage.suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
      }
    } },
    tokens: { countTokens: () => 1 },
    model: { model: "fixture", contextWindow: 32_768, countTokens: () => 1,
      async call(stage, { input }) {
        assert.equal(stage, "extract");
        calls.push(input.messages);
        return { items: [{ kind: "instruction", content: instruction, confidence: 1, sourceIndices: [0] }] };
      },
    },
    embedder: { model: "fixture", dimensions: 1, async embed(texts) {
      return texts.map(() => Float32Array.of(1));
    } },
    diagnostics: event => diagnostics.push(event),
  });

  assert.deepEqual(await service.enqueueCapture(scope, { ...event, messages: [masked, document] }), { status: "accepted" });
  const done = await service.runCapture(scope, event, { document: true });
  assert.equal(done.status, "done");
  assert.deepEqual(calls, [[{ index: 0, role: "user", content: instruction, document: true }]]);
  assert.equal(done.result.memories.length, 1);
  const [row] = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
    storage.hydrate.hydrate(tx, { owner: scope.owner, namespaces: [null] },
      done.result.memories.map(({ id }) => ({ type: "memory", namespace: null, id })), "read"));
  assert.equal(row.memory.kind, "context");
  assert.equal(row.memory.text, instruction);
  assert.deepEqual(row.receipts.map(({ messageId }) => messageId), [document.id]);
  assert.deepEqual(diagnostics.map(({ reason }) => reason), ["document_instruction_as_context"]);
});
