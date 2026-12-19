import assert from "node:assert/strict";
import { buildDocumentCard } from "../../src/routing/index.mjs";
import { factIncarnationBody, hostedV1Digest } from "../../src/index.mjs";
import { clock } from "./masked-dependents.mjs";

export async function corpus({ scope, storage }, { omit = false, early = false, miss = false, clean = true } = {}) {
  const { owner } = scope;
  const selection = { owner, namespaces: [null], accessGenerations: [1] };
  const read = fn => storage.uow.run(owner, { readOnly: true }, fn);
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  const sha = clock.sha256Hex;
  const vector = Float32Array.of(1, ...Array(1535).fill(0));
  const embedding = { model: "fixture", vector };
  const fact = { ...scope, actionId: "test", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest(miss ? "Unrelated [REDACTED]." : "Ferry terminal contact: [REDACTED].")], maskedSpans: 1 } };
  const mark = () => write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
  if (early) await mark();
  const ids = [], records = [];
  for (const name of clean ? ["dock", "library"] : ["dock"]) {
    const session = { client: "fixture", sessionId: name };
    const address = { ...session, messageId: name + "-turn" };
    const message = { id: address.messageId, role: "user", occurredAtMs: 7,
      content: name === "dock" ? "Ferry terminal contact: deck@example.org." : "Library opening times." };
    const canonicalSessionKey = storage.hashSessionKey?.(scope, session.client, name) ?? name;
    const directTurn = { ...message, id: name + "-direct" };
    const { card } = await buildDocumentCard(directTurn, { scope, client: session.client, canonicalSessionKey });
    await write(async tx => {
      await storage.raw.archive(tx, { scope, ...session, eventId: name, payloadDigest: sha(message.content) }, [message, directTurn]);
      const text = "Notebook for " + name;
      const { id, revision } = await storage.memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha(text.toLowerCase()), kind: "fact", origin: "explicit",
        source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding,
      }, [{ ...address, role: "user", occurredAtMs: 7, excerpt: message.content }], 8);
      records.push({ id, revision });
      for (const direct of [false, true]) {
        const key = direct ? card.id : name + "-linked";
        const body = name + (direct ? " schedule" : " checklist");
        ids.push(key);
        const result = await storage.documentCards.put(tx, scope, {
          id: key, scope, origin: direct ? "router" : "manual", title: "Station guide", body,
          contentHash: sha(body), date: null, sourceMessage: direct ? { ...address, messageId: directTurn.id } : null, sentences: [],
          sourceMemories: direct ? [] : [{ id, revision }], stale: [],
        }, omit && key === "dock-linked" ? undefined : embedding);
        assert.equal(result.status, "inserted");
      }
    });
  }
  if (!early) await mark();
  return { read, write, selection, vector, ids, records };
}
