import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const work = globalThis[Symbol.for("test.missing.signer")] = { spellings: 0 };
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/privacy/text.mjs")) return loaded;
    const anchor = "function maskedComparisonTexts(text, wholeSpellings, workLimit) {";
    const input = Buffer.from(loaded.source).toString();
    assert.ok(input.includes(anchor));
    return { ...loaded, source: input.replace(anchor, anchor +
      'if (text.startsWith("Station platform")) globalThis[Symbol.for("test.missing.signer")].spellings++;') };
  },
});

export async function checkSigner({ storage, scope }) {
  hook.deregister();
  const { coreDigest, userFingerprintKey, coreFingerprintLabels } = await import("../../src/privacy/fingerprint.mjs");
  const { clock } = await import("./masked-dependents.mjs");
  const { factIncarnationBody } = await import("../../src/index.mjs");
  const { owner } = scope;
  const key = await userFingerprintKey("synthetic-absent", owner, coreFingerprintLabels);
  const fact = { ...scope, actionId: "pilot", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await coreDigest("Ferry terminal contact: [REDACTED]."), await coreDigest("Ferry terminal contact: [REDACTED].", key)], maskedSpans: 1 } };
  const refs = [];
  const vector = Float32Array.of(1, ...Array(1535).fill(0));
  await storage.uow.run(owner, { pauseLock: true }, async tx => {
    const session = { client: "fixture", sessionId: "station" };
    const messages = Array.from({ length: 8 }, (_, i) => ({ id: "turn" + i, role: "user", occurredAtMs: i + 1,
      content: "Station platform " + i }));
    await storage.raw.archive(tx, { ...session, scope, eventId: "trip",
      payloadDigest: clock.sha256Hex(JSON.stringify(messages)) }, messages);
    for (const [i, message] of messages.entries()) {
      const text = "Notebook inventory " + i;
      const { id } = await storage.memories.insert(tx, scope, {
        text, textHash: "sha256:" + clock.sha256Hex(text.toLowerCase()), kind: "fact", origin: "explicit",
        source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding: { model: "fixture", vector },
      }, [{ ...session, messageId: message.id, role: "user", occurredAtMs: i + 1 }], i + 1);
      refs.push({ type: "memory", namespace: null, id });
    }
    await storage.suppressions.writeFact(tx, fact, clock.sha256Hex(factIncarnationBody(fact)));
  });
  work.spellings = 0;
  const result = await storage.uow.run(owner, { readOnly: true }, tx => storage.hydrate.hydrate(tx,
    { owner, namespaces: [null] }, refs, "read", { receipts: false }));
  assert.deepEqual(result, []);
  assert.equal(work.spellings, 0);
}
