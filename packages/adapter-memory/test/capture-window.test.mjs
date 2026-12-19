import assert from "node:assert/strict";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import test from "node:test";
import { checkWindow, windowCases } from "@cairn-ink/conformance/capture-window";
import { createMemoryAdapter } from "../src/index.mjs";

for (const name of windowCases) test("memory " + name, async () => {
  const storage = createMemoryAdapter({ capabilities: {
    rawArchive: true, documentCards: true, contextRead: true, placement: true, semanticRetrieval: true, inspect: true,
  } });
  await checkWindow(name, { storage, owner: "owner" });
});

test("a delivery veto preserves private document routing only inside the archive window", async () => {
  const scope = { owner: "owner", namespace: null };
  const key = { client: "capture", sessionId: "session", eventId: "event" };
  const base = createMemoryAdapter({ now: clock.nowMs, capabilities: { ...features, rawArchive: true } });
  const writes = [], sends = [];
  const storage = {
    ...base,
    pause: { ...base.pause, async get(...args) {
      const state = await base.pause.get(...args);
      return args[2] === true ? { ...state, ownerMarked: true } : state;
    } },
    fence: { ...base.fence, async visibleSources(tx, scope, sources) { return sources.map(() => false); } },
    documentCards: { ...base.documentCards, async put(tx, scope, card, embedding) {
      writes.push([card.sourceMessage.messageId, embedding]);
      return base.documentCards.put(tx, scope, card, embedding);
    } },
  };
  const service = createMemoryService({
    storage, clock, config: { documentCards: { enabled: true } },
    documentCardSessionKey: ({ sessionId }) => sessionId,
    gate: { async assertOpen() {} }, tokens: { countTokens: () => 1 },
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1,
      async call(...args) { sends.push(args); return { items: [] }; } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      sends.push(texts);
      return texts.map(() => Float32Array.of(1, ...Array(1535).fill(0)));
    } },
  });
  const messages = ["inside", "outside"].map(id => ({
    id, content: "The " + id + " shelf contains six copper trays.", role: "user", occurredAtMs: clock.nowMs(),
  }));
  assert.equal((await service.enqueueCapture(scope, { ...key, messages })).status, "accepted");
  const result = await service.runCapture(scope, key, { document: true, archiveMessageIds: ["inside"] });
  assert.equal(result.status, "done");
  assert.deepEqual(sends, []);
  assert.deepEqual(writes, [["inside", undefined]]);
});
