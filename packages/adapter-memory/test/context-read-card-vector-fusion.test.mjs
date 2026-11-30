import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { FUSION_PRESETS, RRF_PRESETS } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { readTokenSigner } from "../../core/src/service/context-read-tokens.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const queryEmbedding = { model: "fixture", vector: Float32Array.of(1, 0) };
const request = { query: "petrel", types: ["card"], intent: "current", limit: 24 };

function fixture() {
  const now = () => 1;
  const adapter = createMemoryAdapter({
    now, newId: () => "memory",
    capabilities: { contextRead: true, documentCards: true, documentCardSearch: true, semanticRetrieval: true },
  });
  const service = (cardVector = adapter.contextRead.cardVector) => createMemoryService({
    storage: { ...adapter, contextRead: { ...adapter.contextRead, cardVector: cardVector ?? undefined } },
    config: {}, gate: { async assertOpen() {} }, tokens: { countTokens: () => 0 },
    clock: { ...assemblyClock(now), nowMs: now },
    embedQuery: { async embedQuery() { return queryEmbedding; } },
  });
  const write = fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn);
  const putCard = (id, title, vector) => write(tx => adapter.documentCards.put(tx, scope, {
    id, scope, title, origin: "manual", body: "Field notes from the coast.", contentHash: id,
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
  }, vector && { model: queryEmbedding.model, vector }));
  const putMemory = () => write(tx => adapter.memories.insert(tx, scope, {
    kind: "fact", origin: "explicit", text: "The petrel nests on a cliff.", textHash: "sha256:" + "a".repeat(64),
    confidence: 1, source: { kind: "import", client: null, sessionId: null },
    embedding: { ...queryEmbedding, vector: [...queryEmbedding.vector] },
  }, [], 1));
  return { adapter, service, putCard, putMemory };
}

test("the vector match ranks first over a lexical-only card hit", async () => {
  const { service, putCard } = fixture();
  await putCard("a-lexical-match", "Petrel", [-1, 0]);
  await putCard("z-vector-match", "Seabird", queryEmbedding.vector);
  const { depth } = RRF_PRESETS["rrf-k60-d12"];
  for (let i = 1; i < depth; i++) await putCard(`other-${i}`, "Observation", [0, 1]);

  const { items, trace } = await service().findCandidates(readSet, request);
  const { weights } = RRF_PRESETS[trace.preset];
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const { lexicalWeight, vectorWeight } = FUSION_PRESETS.hosted;
  assert.ok(trace.cardWeights);
  for (const [index, weight] of [lexicalWeight, vectorWeight].entries()) {
    assert.ok(Math.abs(trace.cardWeights[index] - total * weight / (lexicalWeight + vectorWeight)) < Number.EPSILON);
  }
  assert.equal(items[0].ref.id, "z-vector-match");
  assert.equal(items[0].channels.lexical, null);
  assert.equal(items[0].channels.semantic.rank, 1);
  const lexicalMatch = items.find(({ ref }) => ref.id === "a-lexical-match");
  assert.equal(lexicalMatch.channels.lexical.rank, 1);
  assert.equal(lexicalMatch.channels.semantic, null);
});

test("with no card vectors the response matches the same request without the card vector port", async () => {
  const { adapter, service, putCard, putMemory } = fixture();
  await putCard("lexical-match", "Petrel");
  await putMemory();
  const input = { ...request, types: ["memory", "card"] };
  await adapter.contextRead.prepareLexical(readSet, { types: input.types, intent: input.intent }, {});
  let probes = 0;
  const withPort = service((...args) => {
    probes++;
    return adapter.contextRead.cardVector(...args);
  });
  const actual = await withPort.findCandidates(readSet, input);
  const baseline = await service(null).findCandidates(readSet, input);
  assert.equal(probes, 1);
  assert.equal(actual.trace.effective, "hybrid");
  assert.equal(Object.hasOwn(actual.trace, "cardWeights"), false);
  assert.equal(Object.hasOwn(actual.trace, "cardWeightsRule"), false);
  assert.equal(JSON.stringify(actual), JSON.stringify(baseline));
});

test("a semantic cursor with the previous card-weight binding is stale", async () => {
  const { adapter, service, putCard, putMemory } = fixture();
  await putCard("vector-match", "Seabird", queryEmbedding.vector);
  await putMemory();
  const { findCandidates } = service();
  const input = { ...request, types: ["memory", "card"], limit: 1 };
  const first = await findCandidates(readSet, input);
  assert.ok(first.nextCursor);
  assert.ok(first.trace.cardWeights);
  assert.equal(first.trace.cardWeightsRule, "max-v1");

  const identity = await adapter.uow.run(scope.owner, { readOnly: true }, tx => adapter.contextRead.identity(tx));
  const signer = readTokenSigner(identity);
  const token = await signer.decode("cursor", first.nextCursor);
  const config = { family: first.trace.family, preset: first.trace.preset, embedder: null,
    tokenizer: first.trace.tokenizer, representation: first.trace.representation };
  const legacyBinding = await signer.bind("ranking-config",
    [config, "hybrid", first.channels.semantic.state, first.trace.cardWeights]);
  const legacyCursor = await signer.encode("cursor", { ...token, c: legacyBinding });

  assert.equal((await findCandidates(readSet, { ...input, cursor: first.nextCursor })).items[0].rank, 2);
  await assert.rejects(findCandidates(readSet, { ...input, cursor: legacyCursor }), { code: "cursor_stale" });
});

test("a cursor becomes stale when card weights drop out of an otherwise hybrid ranking", async () => {
  const { adapter, service, putCard, putMemory } = fixture();
  await putCard("vector-match", "Seabird", queryEmbedding.vector);
  await putMemory();
  let includeCardRows = true;
  const { findCandidates } = service(async (...args) => {
    const result = await adapter.contextRead.cardVector(...args);
    return includeCardRows ? result : { ...result, rows: [] };
  });
  const input = { ...request, types: ["memory", "card"], limit: 1 };
  const first = await findCandidates(readSet, input);
  assert.ok(first.trace.cardWeights);
  assert.ok(first.nextCursor);
  const next = await findCandidates(readSet, { ...input, cursor: first.nextCursor });
  assert.deepEqual(next.trace.cardWeights, first.trace.cardWeights);

  includeCardRows = false;
  const withoutCardRows = await findCandidates(readSet, input);
  assert.equal(withoutCardRows.channels.semantic.state, "ready");
  assert.equal(Object.hasOwn(withoutCardRows.trace, "cardWeights"), false);
  await assert.rejects(findCandidates(readSet, { ...input, cursor: first.nextCursor }), { code: "cursor_stale" });
});
