import assert from "node:assert/strict";
import { hostedV1Digest, factIncarnationBody } from "../../src/index.mjs";
import { clock } from "./masked-dependents.mjs";

export async function prefix({ storage, scope }, count, shared = false) {
  const { owner } = scope;
  const selection = { owner, namespaces: [null] };
  const read = fn => storage.uow.run(owner, { readOnly: true }, fn);
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  const sha = clock.sha256Hex;
  const vector = Float32Array.of(1, ...Array(1535).fill(0));
  const embedding = { model: "fixture", vector };
  const fact = { ...scope, actionId: "pilot", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest("Ferry terminal contact: [REDACTED].")], maskedSpans: 1 } };
  const ids = [];
  await write(async tx => {
    const session = { client: "fixture", sessionId: "port" };
    const messages = Array.from({ length: count }, (_, i) => ({ id: "turn" + i, role: "user", occurredAtMs: i + 1,
      content: i ? "Ferry terminal contact: deck" + i + "@example.org." : "Library opening hours." }));
    const archived = await storage.raw.archive(tx, { ...session, scope, eventId: "trip",
      payloadDigest: sha(JSON.stringify(messages)) }, messages);
    assert.equal(archived.archived, count);
    for (const [i, message] of messages.entries()) {
      const text = "Notebook inventory " + i;
      const row = await storage.memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha(text.toLowerCase()), kind: "fact", origin: "explicit",
        source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding,
      }, [{ ...session, messageId: shared && i ? messages[1].id : message.id, role: "user", occurredAtMs: shared && i ? 2 : i + 1 }], i + 1);
      ids.push(row.id);
    }
    await storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact)));
  });
  return { ids, read, selection, vector };
}
