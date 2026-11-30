import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const input = { query: "petrel", types: ["card"], intent: "current" };
const embedding = { model: "fixture", vector: Float32Array.of(1, 0) };

test("card-only embedding dispatch depends on stored vectors within the read set", async () => {
  const adapter = createMemoryAdapter({ capabilities: {
    contextRead: true, documentCards: true, documentCardSearch: true, semanticRetrieval: true, fingerprintKey: true,
  } });
  let calls = 0;
  const service = (storage) => createMemoryService({
    storage, clock: assemblyClock(() => 0), config: {}, gate: { async assertOpen() {} },
    tokens: { countTokens: () => 0 },
    model: { model: "unused", contextWindow: 1, countTokens: () => 0, async call() { assert.fail("Unexpected model call"); } },
    embedQuery: { async embedQuery() { calls++; return embedding; } },
  });
  const noMemoryVector = service({ ...adapter, vector: undefined });
  const card = { scope, id: "notes", origin: "manual", title: "Petrel", body: "Field notes.",
    contentHash: "content", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  const put = (record, vector) => adapter.uow.run(record.scope.owner, { pauseLock: true },
    tx => adapter.documentCards.put(tx, record.scope, record, vector));
  const storeVector = vector => adapter.uow.run(scope.owner, { pauseLock: true }, tx =>
    adapter.documentCards.putEmbedding(tx, scope, { id: card.id, scope, bodyRevision: 1 }, card.contentHash,
      { ...vector, dimensions: vector.vector.length }));
  const disabledRead = () => noMemoryVector.findCandidates(readSet, { ...input, semantic: false });
  await put(card);
  await put({ ...card, scope: { ...scope, namespace: "other" } }, embedding);
  await disabledRead();
  const disabled = await disabledRead();
  assert.deepEqual(disabled.items.map(({ ref }) => ref.id), [card.id]);
  const empty = await noMemoryVector.findCandidates(readSet, input);
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(empty), JSON.stringify(disabled));

  const keyed = service(adapter);
  const oldPort = service({ ...adapter, contextRead: { ...adapter.contextRead, cardVector: undefined } });
  const base = await oldPort.findCandidates(readSet, input);
  assert.equal(JSON.stringify(await keyed.findCandidates(readSet, input)), JSON.stringify(base));
  assert.equal(calls, 0);
  await keyed.findCandidates(readSet, { ...input, types: ["memory", "card"] });
  assert.equal(calls, 1);

  assert.equal(await storeVector({ ...embedding, model: "other-model" }), "stored");
  await disabledRead();
  assert.equal(JSON.stringify(await noMemoryVector.findCandidates(readSet, input)), JSON.stringify(await disabledRead()));
  assert.equal(calls, 2, "A stored vector from any model triggers embedding");
  assert.equal(await storeVector(embedding), "stored");
  const match = await noMemoryVector.findCandidates(readSet, input);
  assert.equal(calls, 3);
  assert.equal(match.items[0].channels.semantic.rank, 1);

  const withoutPresencePort = service({
    ...adapter, vector: undefined, contextRead: { ...adapter.contextRead, cardVectorsStored: undefined },
  });
  assert.equal(JSON.stringify(await withoutPresencePort.findCandidates(readSet, input)), JSON.stringify(await disabledRead()));
  assert.equal(calls, 3);
});
