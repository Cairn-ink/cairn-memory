import assert from "node:assert/strict";
import { createMemoryAdapter } from "../../packages/adapter-memory/src/index.mjs";
import { assemblyClock, fixtureCount, formatAssembly } from "../../packages/conformance/src/context-assembly-cases.mjs";
import { createMemoryService } from "../../packages/core/src/service/index.mjs";

// Compare the emitted bytes by running this fixture against each revision.
const scope = { owner: "fixture-owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const query = "petrel";
const now = () => 1;
const clock = { ...assemblyClock(now), nowMs: now };
const adapter = createMemoryAdapter({
  capabilities: { contextRead: true, documentCards: true, documentCardSearch: true, inspect: true,
    semanticRetrieval: true, rawArchive: true, contextRawRead: true },
  newId: () => "fixture-memory", now,
});
const storage = { ...adapter, contextRead: { ...adapter.contextRead,
  async identity() { return { storeId: "fixture-store", cursorKey: new Uint8Array(32).fill(1) }; },
} };
const deps = { storage, clock, contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly };
const keyless = createMemoryService({ ...deps, profile: "keyless-local" });
const embedding = { model: "fixture", vector: Float32Array.of(1, 0, 0, 0) };
const keyed = {
  ...deps, config: {}, gate: { async assertOpen() {} }, tokens: { countTokens: () => 0 },
  embedQuery: { async embedQuery() { return embedding; } },
};
const service = createMemoryService(keyed);
const withoutCardVectors = createMemoryService({ ...keyed,
  storage: { ...storage, contextRead: { ...storage.contextRead, cardVector: undefined } },
});
const write = fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn);
const emit = value => process.stdout.write(JSON.stringify(value) + "\n");

await write(tx => adapter.memories.insert(tx, scope, {
  kind: "fact", origin: "explicit", text: "The petrel nests on a cliff.", textHash: "sha256:" + "a".repeat(64),
  confidence: 1, source: { kind: "import", client: null, sessionId: null },
  embedding: { ...embedding, vector: [...embedding.vector] },
}, [], 1));
const card = {
  id: "fixture-card", scope, origin: "manual", title: "Field notes", body: "A petrel patrols the coast.",
  contentHash: "fixture-content", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
};
await write(tx => adapter.documentCards.put(tx, scope, card));
await write(tx => adapter.raw.archive(tx, {
  scope, client: "fixture", sessionId: "observation", eventId: "turn", payloadDigest: "b".repeat(64),
}, [{ id: "turn", role: "user", content: "A petrel passed the headland.", occurredAtMs: 1 }]));

for (const selected of [keyless, service, withoutCardVectors]) {
  for (const types of [["card"], ["memory", "card"]]) {
    for (const semantic of selected === keyless ? [undefined, false] : [undefined, false, true]) {
      const input = { query, types, intent: "current", semantic };
      const found = await selected.findCandidates(readSet, input);
      assert.ok(found.items.some(({ ref }) => ref.id === card.id));
      const read = await selected.readContext(readSet, { ...input, raw: true });
      assert.equal(read.diagnostics.coverage.raw, "included");
      const fetched = await selected.fetchEvidence(readSet, { snapshot: read.snapshot });
      emit({ found, read, fetched });
    }
  }
}
for (const method of ["findCandidates", "readContext"]) {
  try {
    await keyless[method](readSet, { query, types: ["card"], intent: "current", semantic: true });
    assert.fail("Expected keyless semantic refusal");
  } catch (error) {
    assert.equal(error.code, "invalid_input");
    emit({ code: error.code, diagnostics: error.diagnostics });
  }
}

await write(tx => adapter.documentCards.put(tx, scope,
  { ...card, body: "A petrel circles the cliffs.", contentHash: "changed-content" }, embedding));
for (const selected of [keyless, service]) {
  const compact = await selected.readContext(readSet, {
    query, types: ["memory"], intent: "current", representation: "memory-compact-v1", raw: false,
  });
  const raw = await adapter.uow.run(scope.owner, { readOnly: true },
    tx => adapter.contextRead.raw.search(tx, readSet, query, { limit: 12 }));
  assert.equal(raw.coverage, "included");
  emit({ compact, raw });
}
