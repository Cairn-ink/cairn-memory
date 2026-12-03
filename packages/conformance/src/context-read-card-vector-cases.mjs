import { RRF_PRESETS } from "@cairn-ink/core";
import { buildDocumentCard, cardPassageTexts, documentCardEmbeddingText } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "./context-assembly-cases.mjs";
import { check, equal, rejects, row } from "./support.mjs";

/** @import { ContextCardRef, ContextReadSet, FindCandidatesInput, ReadContextInput, ReadContractStorage,
 * ReadContextResult, Scope, Tx } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

const model = "test";
const body = "Petrels navigate the open ocean.";
const query = "seabird wayfinding";
/** @type {ConformanceCase["needs"]} */
const needs = ["contextRead", "documentCards", "rawArchive", "semanticRetrieval"];
const requests = { documentCardSearch: true };

export const cardVectorPayloadSamples = [
  { name: "the short embedding text", body, text: documentCardEmbeddingText },
  { name: "the long embedding text", body: "好".repeat(4_500), text: documentCardEmbeddingText },
  { name: "one card passage", body: "Watch the reeds. " + body, passageEnd: "Watch the reeds.".length,
    text: (/** @type {Parameters<typeof cardPassageTexts>[0]} */ card) => cardPassageTexts(card)[0] },
];

/** @param {ReadContextResult} result */
function assembledCardIds(result) {
  return result.assembly.items.map(({ ref }) => {
    check(ref.type === "card", "Expected an assembled card");
    return ref.id;
  });
}

/** @param {CaseContext} ctx @param {{ cardOnly?: boolean, monotonicMs?: () => number }} [options] */
function fixture(ctx, { cardOnly = false, monotonicMs } = {}) {
  const storage = /** @type {ReadContractStorage} */ (ctx.adapter);
  const { contextRead, documentCards, raw, uow } = storage;
  if (!contextRead?.cardVector) return;
  check(documentCards && raw?.fenceSession, "Expected card and Raw ports");
  const fenceSession = raw.fenceSession.bind(raw);
  const archive = raw.archive.bind(raw);
  const putCard = documentCards.put.bind(documentCards);
  const { cardVector } = contextRead;
  const scope = ctx.scope(null);
  /** @type {ContextReadSet} */
  const set = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  /** @type {FindCandidatesInput} */
  const input = { query, types: ["card"], intent: "current", semantic: true };
  const embedding = { vector: Float32Array.from(ctx.vec(0)), model };
  const controls = { calls: 0, embedCalls: 0, model, staleRow: /** @type {{ ref: ContextCardRef, distance: number } | undefined} */ (undefined),
    probeCalls: 0, probeFails: false, embeddingFails: false, continuing: false,
    withholdId: /** @type {string | undefined} */ (undefined), withholdAfterRanking: false };
  /** @type {WeakSet<Tx>} */
  const lexicalTransactions = new WeakSet();
  /** @type {WeakSet<Tx>} */
  const withheldTransactions = new WeakSet();
  const service = createMemoryService({
    storage: {
      ...storage,
      ...(cardOnly && { vector: undefined }),
      documentCards: { ...documentCards, async visibilityInputs(tx, ...args) {
        check(documentCards.visibilityInputs, "Expected the card loader");
        const inputs = await documentCards.visibilityInputs(tx, ...args);
        const withhold = controls.withholdAfterRanking ? !lexicalTransactions.has(tx) : withheldTransactions.has(tx);
        return withhold ? inputs.map((input, i) =>
          args[1][i]?.id === controls.withholdId ? null : input) : inputs;
      } },
      contextRead: {
        ...contextRead,
        ...(contextRead.cardVectorsStored && { async cardVectorsStored(tx, ...args) {
          controls.probeCalls++;
          if (controls.probeFails) throw new Error("Card vector probe failed");
          return contextRead.cardVectorsStored?.(tx, ...args) ?? false;
        } }),
        lexical(tx, ...args) {
          lexicalTransactions.add(tx);
          return contextRead.lexical(tx, ...args);
        },
        async cardVector(tx, ...args) {
          controls.calls++;
          equal(args[3], 24, "Card and memory retrieval use the same horizon");
          check(lexicalTransactions.has(tx) || controls.continuing, "Card vectors share the lexical transaction");
          const result = await cardVector.call(contextRead, tx, ...args);
          if (controls.withholdId) withheldTransactions.add(tx);
          return controls.staleRow ? { ...result, rows: [controls.staleRow, ...result.rows] } : result;
        },
      },
    },
    clock: assemblyClock(monotonicMs), config: {}, gate: { async assertOpen() {} }, tokens: { countTokens: () => 0 },
    model: { model: "unused", contextWindow: 1, countTokens: () => 0,
      async call() { throw new Error("Unexpected model call"); } },
    embedder: { model, dimensions: embedding.vector.length,
      async embed() { throw new Error("Unexpected passage embedding"); } },
    embedQuery: { async embedQuery() {
      controls.embedCalls++;
      if (controls.embeddingFails) throw new Error("Query embedding failed");
      return { ...embedding, model: controls.model };
    } },
    contextReadFormat: formatAssembly, contextReadCounter: { count: fixtureCount },
  });
  const { findCandidates, readContext } = service;
  check(findCandidates && readContext, "Expected Context Read methods");
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const write = fn => uow.run(ctx.owner, { pauseLock: true }, fn);
  /** @param {Parameters<typeof putCard>[2]} card @param {Parameters<typeof putCard>[3]} [vector] */
  const put = (card, vector) => write(tx => putCard(tx, scope, card, vector));
  /** @param {string} id @param {Parameters<typeof putCard>[3] | null} [vector] */
  async function manual(id, vector = embedding) {
    /** @type {Parameters<typeof putCard>[2]} */
    const card = { id, scope, origin: "manual", title: "Migration", body, contentHash: await ctx.hash(body),
      date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
    await put(card, vector ?? undefined);
    return card;
  }
  async function router() {
    const sourceMessage = { client: "fixture", sessionId: "source", messageId: "turn" };
    const message = { id: sourceMessage.messageId, role: /** @type {const} */ ("user"), content: body, occurredAtMs: 1 };
    const { client, sessionId } = sourceMessage;
    await write(tx => archive(tx, { scope, client, sessionId, eventId: "turn", payloadDigest: "a".repeat(64) }, [message]));
    const canonicalSessionKey = ctx.harness.hashSessionKey?.(sourceMessage.client, sourceMessage.sessionId) ?? sourceMessage.sessionId;
    const { card } = await buildDocumentCard(message, { scope, client: sourceMessage.client, canonicalSessionKey });
    check(card, "Expected a routed card");
    await put({ id: card.id, scope, origin: "router", title: card.title, body: card.body, contentHash: await ctx.hash(card.body),
      date: card.date, sourceMessage, sourceMemories: [], sentences: [], stale: [] }, embedding);
    return sourceMessage;
  }
  /** @param {Parameters<typeof fenceSession>[2]} source */
  const forget = source => write(tx => fenceSession(tx, scope, source));
  /** @param {Partial<FindCandidatesInput>} [overrides] */
  const find = overrides => findCandidates(set, { ...input, ...overrides });
  /** @param {Partial<ReadContextInput>} [overrides] */
  const read = overrides => readContext(set, { ...input, raw: false, ...overrides });
  /** @param {number} [depth] */
  const vectors = (depth = 24) => uow.run(ctx.owner, { readOnly: true },
    tx => cardVector.call(contextRead, tx, set, embedding.vector, model, depth, {}));
  return { controls, scope, storage, write, put, manual, router, forget, find, read, vectors };
}

/** @type {readonly ConformanceCase[]} */
export const contextReadCardVectorCases = [
  {
    id: "T-CONTEXT-CARD-VECTOR-1",
    title: "finds a vector-only paraphrase and merges distances with canonical ties",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      if (!f) return;
      for (const id of ["\u{10000}", "\uE000"]) await f.manual(id);
      equal((await f.find({ semantic: false })).items, [], "The paraphrase has no lexical hits");
      equal((await f.find({ intent: "history" })).items, [], "History excludes semantic cards");
      equal(f.controls.calls, 0, "Disabled and history reads do not scan card vectors");
      const cardOnly = await f.find();
      equal(cardOnly.channels.semantic.state, "ready", "Complete non-empty cards are ready");
      equal(cardOnly.coverage.byType.card, {
        eligible: 2, indexed: 2, embedded: 2, scanned: 2, embeddedFraction: 1, scannedFraction: 1,
      }, "Card coverage records the scan");
      equal(cardOnly.items.map(({ ref, channels }) => [ref.id, channels.lexical, channels.semantic]),
        [["\uE000", null, { rank: 1, rawScore: 1 }], ["\u{10000}", null, { rank: 2, rawScore: 1 }]],
        "Equal card scores use ascending UTF-8 IDs");
      await f.manual("distant", { model, vector: ctx.vec(1) });
      for (const [text, distance] of /** @type {const} */ ([["A map with a compass.", 0], ["A chart with bearings.", 0.5]])) {
        const memory = await row(ctx, text, distance);
        await f.write(tx => f.storage.memories.insert(tx, f.scope, memory, [], 1));
      }
      const mixed = await f.find({ types: ["memory", "card"] });
      equal(mixed.items.map(({ ref }) => ref.type), ["card", "card", "card", "memory", "memory"],
        "Heavier semantic weights rank vector-only cards ahead of vector-only memories");
      equal(mixed.items.map(({ channels }) => channels.semantic?.rank), [1, 2, 5, 3, 4],
        "The shared semantic channel still orders by distance and canonical ties");
      equal(mixed.coverage.depths.semantic, 5, "Depth counts both types");
      const calls = f.controls.calls;
      const memoryOnly = await f.find({ types: ["memory"] });
      equal(f.controls.calls, calls, "A memory-only read never scans card vectors");
      equal(memoryOnly.items.map(({ ref }) => ref.type), ["memory", "memory"], "A memory-only read excludes cards");
      const unembedded = await row(ctx, "Drifting samples measure currents.");
      await f.write(tx => f.storage.memories.insert(tx, f.scope, unembedded, [], 1));
      const cardsWithIncompleteMemory = await f.find({ types: ["memory", "card"] });
      equal(cardsWithIncompleteMemory.items.map(({ ref }) => ref.type), ["card", "card", "card"],
        "Complete cards can contribute while incomplete memory vectors are withheld");
    },
  },
  {
    id: "T-CONTEXT-CARD-VECTOR-2",
    title: "rejects forgotten-source vectors even when the port returns a retained row",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      if (!f) return;
      const source = await f.router();
      const visible = await f.manual("visible");
      const before = await f.vectors();
      const forgotten = before.rows.find(({ ref }) => ref.id !== visible.id);
      check(forgotten, "The source-backed card starts visible");
      await f.forget(source);
      equal((await f.vectors()).coverage, { eligible: 1, embedded: 1, complete: true },
        "Forgotten-source cards are excluded from adapter coverage");
      f.controls.staleRow = forgotten;
      equal((await f.find()).items.map(({ ref }) => ref.id), [visible.id], "Find rechecks the stale card row");
      equal(assembledCardIds(await f.read()), [visible.id], "Assembly withholds forgotten cards");
    },
  },
  {
    id: "T-CONTEXT-CARD-VECTOR-3",
    title: "uses no rows from an incomplete card part and ignores stale vectors and other models",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      if (!f) return;
      const updated = await f.manual("updated");
      const usable = await f.manual("usable");
      const changed = "Gannets plunge after fish.";
      equal((await f.put({ ...updated, body: changed, contentHash: await ctx.hash(changed) })).status, "replaced",
        "The card body changes without a replacement embedding");
      const partial = await f.vectors();
      equal(partial.rows.map(({ ref }) => ref.id), [usable.id], "The old body vector is gone");
      equal(partial.coverage, { eligible: 2, embedded: 1, complete: false }, "A stale vector leaves coverage incomplete");
      const incomplete = await f.find();
      equal(incomplete.items, [], "Incomplete card coverage contributes no rows");
      equal(incomplete.coverage.byType.card, {
        eligible: 2, indexed: 2, embedded: 1, scanned: 2, embeddedFraction: 0.5, scannedFraction: 1,
      }, "Coverage reports examined and usable cards independently");
      equal(incomplete.coverage.depths.semantic, 0, "An incomplete card part contributes zero semantic depth");
      const memory = await row(ctx, "A compass works without a satellite.");
      await f.write(tx => f.storage.memories.insert(tx, f.scope, { ...memory, embedding: { model, vector: ctx.vec(0) } }, [], 1));
      const mixed = await f.find({ types: ["memory", "card"] });
      equal(mixed.items.map(({ ref }) => ref.type), ["memory"], "Incomplete cards stay out of a ready memory channel");
      f.controls.model = "another-model";
      const wrongModel = await f.find();
      equal(wrongModel.items, [], "Another model's embedding is unused");
      equal(wrongModel.coverage.byType.card?.embedded, null, "Zero usable vectors preserve lexical diagnostics");
    },
  },
  {
    id: "T-CONTEXT-CARD-VECTOR-4",
    title: "assembles vector-only cards and rechecks a retained cursor page",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      if (!f) return;
      for (const id of ["first", "second"]) await f.manual(id);
      const first = await f.find({ limit: 1 });
      check(first.nextCursor, "Expected a continuation for a vector-only ranking");
      const cursor = first.nextCursor;
      equal(assembledCardIds(await f.read()), ["first", "second"],
        "Assembly hydrates both semantic-only cards");
      f.controls.continuing = true;
      equal((await f.find({ cursor })).items.map(({ ref }) => ref.id), ["second"], "The cursor resumes a semantic ranking");
      // The first card keeps the channel ready while the retained page is rechecked.
      f.controls.withholdId = "second";
      await rejects(() => f.find({ cursor }), "cursor_stale");
      f.controls.continuing = false;
      f.controls.withholdAfterRanking = true;
      const read = await f.read();
      equal(read.diagnostics.candidates.count, 2, "Both cards reached assembly");
      equal(assembledCardIds(read), ["first"], "Assembly rechecks visibility after ranking");
    },
  },
];

/** @type {ConformanceCase} */
export const contextReadCardVectorDispatchCase = {
  id: "T-CONTEXT-CARD-VECTOR-5",
  title: "checks for stored card vectors before dispatching a card-only query embedding",
  needs, requests,
  async run(ctx) {
    const cards = fixture(ctx, { cardOnly: true, monotonicMs: () => 0 });
    const mixed = fixture(ctx);
    check(cards && mixed, "Expected a card vector port");
    const card = await cards.manual("visible", null);
    const input = { query: "migration", semantic: undefined };
    await cards.find({ ...input, semantic: false });
    const disabled = await cards.find({ ...input, semantic: false });
    equal(disabled.items.map(({ ref }) => ref.id), [card.id], "The lexical ranking contains the card");
    const enabled = await cards.find(input);
    equal(cards.controls.embedCalls, 0, "A card-only read with no stored vectors makes no provider call");
    equal(JSON.stringify(enabled), JSON.stringify(disabled), "The response matches the semantic-off bytes");

    await mixed.find({ types: ["memory", "card"] });
    equal(mixed.controls.embedCalls, 1, "The mixed read embeds once with no card vectors");
    const revised = "Petrels navigate the open ocean by scent.";
    await cards.put({ ...card, body: revised, contentHash: await ctx.hash(revised) }, { model, vector: ctx.vec(0) });
    const semantic = await cards.find(input);
    equal(cards.controls.embedCalls, 1, "A stored vector permits one provider call");
    equal(semantic.items.map(({ ref, channels }) => [ref.id, channels.semantic?.rank]),
      [[card.id, 1]], "The semantic channel uses the card vector");
  },
};

/** @type {readonly ConformanceCase[]} */
export const contextReadCardVectorCursorCases = [
  {
    id: "T-CONTEXT-CARD-VECTOR-11",
    title: "keeps a lexical-only card in the first page when card vectors join",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      check(f && f.storage.documentCards?.putEmbedding, "Expected card vector reads and writes");
      const { putEmbedding } = f.storage.documentCards;
      const distant = ctx.vec(1);
      const lexical = await f.manual("lexical", { model, vector: distant });
      const unrelated = { ...lexical, id: "unrelated", title: "Coastal observations" };
      await f.put(unrelated);
      // Fill the fusion depth with nearer memories so both cards stay below the semantic cutoff.
      const { depth } = RRF_PRESETS["rrf-k60-d12"];
      for (let i = 0; i < depth; i++) {
        const memory = await row(ctx, `A compass reading from station ${i}.`, 0);
        await f.write(tx => f.storage.memories.insert(tx, f.scope, memory, [], 1));
      }
      const input = /** @type {const} */ ({ query: "migration", types: ["memory", "card"], limit: 1, deadlineMs: 5_000 });
      const before = await f.find(input);
      equal(before.trace.effective, "hybrid", "Memory vectors already contribute to fusion");
      equal(before.trace.cardWeights, undefined, "Incomplete card coverage contributes no card vectors");
      equal(before.items.map(({ ref, rank }) => [ref.id, rank]), [[lexical.id, 1]], "The lexical card starts in the pack");

      equal(await f.write(tx => putEmbedding(tx, f.scope, { id: unrelated.id, scope: f.scope, bodyRevision: 1 },
        unrelated.contentHash, { model, dimensions: distant.length, vector: distant })), "stored", "The unrelated card gains a vector");
      const after = await f.find(input);
      equal(after.trace.cardWeightsRule, "max-v1", "Complete card coverage activates the card fusion rule");
      equal(after.items.map(({ ref, rank }) => [ref.id, rank]), [[lexical.id, 1]], "The lexical card keeps its place in the pack");
      equal(after.items[0]?.channels.semantic, null, "The card is still lexical-only");
    },
  },
  ...[
    { id: "6", scenario: "a failed card probe", probeFails: true },
    { id: "8", scenario: "a successful card embedding" },
    { id: "9", scenario: "a mixed memory and card embedding", mixed: true },
    { id: "10", scenario: "a failed card embedding", embeddingFails: true },
  ].map(({ id, scenario, probeFails = false, mixed = false, embeddingFails = false }) => ({
    id: `T-CONTEXT-CARD-VECTOR-${id}`,
    title: `resumes a cursor after ${scenario}`,
    needs, requests,
    /** @param {CaseContext} ctx */
    async run(ctx) {
      const f = fixture(ctx, { monotonicMs: () => 0 });
      check(f && f.storage.vector, "Expected card and memory vector ports");
      for (const id of ["first", "second"]) await f.manual(id);
      if (mixed) {
        const memory = await row(ctx, "A compass works without a satellite.");
        await f.write(tx => f.storage.memories.insert(tx, f.scope, { ...memory, embedding: { model, vector: ctx.vec(0) } }, [], 1));
      }
      f.controls.probeFails = probeFails;
      f.controls.embeddingFails = embeddingFails;
      /** @type {Partial<FindCandidatesInput>} */
      const input = { query: "migration", types: mixed ? ["memory", "card"] : ["card"],
        semantic: mixed || probeFails ? undefined : true, limit: 1 };
      const first = await f.find(input);
      check(first.nextCursor && first.items.length === 1, "Expected a ranked first page and continuation");
      const firstCalls = Number(!probeFails);
      const resumeCalls = Number(!probeFails && !embeddingFails);
      equal(f.controls.embedCalls, firstCalls, "First page provider calls");
      equal(f.controls.probeCalls, mixed ? 0 : 1, "First page vector probe calls");
      const { probeCalls } = f.controls;
      f.controls.probeFails = false;
      f.controls.embeddingFails = false;
      f.controls.continuing = true;
      const next = await f.find({ ...input, cursor: first.nextCursor }).finally(() => {
        equal(f.controls.embedCalls - firstCalls, resumeCalls, "Cursor provider calls");
        equal(f.controls.probeCalls - probeCalls, mixed ? 0 : resumeCalls, "Cursor vector probe calls");
      });
      equal(next.items.map(({ rank }) => rank), [2], "Cursor returns the next rank");
      check(next.items[0]?.ref.id !== first.items[0]?.ref.id, "Cursor returns a different item");
      if (!mixed) equal(next.nextCursor, null, "Both matching cards were served");
    },
  })),
  {
    id: "T-CONTEXT-CARD-VECTOR-7",
    title: "continues a lexical cursor after a card vector write without calling the provider",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx, { monotonicMs: () => 0 });
      const putEmbedding = f?.storage.documentCards?.putEmbedding;
      check(f && putEmbedding, "Expected a card embedding write port");
      const card = await f.manual("first", null);
      await f.manual("second", null);
      const input = { query: "migration", limit: 1 };
      const first = await f.find(input);
      const cursor = first.nextCursor;
      check(cursor, "Expected a lexical continuation");
      equal(f.controls.probeCalls, 1, "First page checks for stored vectors");
      equal(f.controls.embedCalls, 0, "First page makes no provider call");
      const vector = ctx.vec(0);
      equal(await f.write(tx => putEmbedding(tx, f.scope, { id: card.id, scope: f.scope, bodyRevision: 1 },
        card.contentHash, { model, dimensions: vector.length, vector })), "stored", "A usable vector was stored");
      const next = await f.find({ ...input, cursor });
      equal(next.items.map(({ rank }) => rank), [2], "Cursor returns the next rank");
      equal(f.controls.probeCalls, 1, "The lexical cursor skips the vector probe");
      equal(f.controls.embedCalls, 0, "The lexical cursor makes no provider call");
    },
  },
];

/** @param {ReadContractStorage} storage @param {Scope} scope
 * @param {{ model: string, vector: Float32Array }} embedding @param {number} expectedCalls */
export async function checkCardVectorDispatch(storage, scope, embedding, expectedCalls) {
  check(storage.vector, "Expected a memory vector port for the mixed read");
  let calls = 0;
  /** @param {ReadContractStorage} keyedStorage */
  function service(keyedStorage) {
    const { findCandidates } = createMemoryService({
      storage: keyedStorage, config: {}, clock: assemblyClock(() => 0), tokens: { countTokens: () => 0 },
      gate: { async assertOpen() {} },
      model: { model: "unused", contextWindow: 1, countTokens: () => 0,
        async call() { throw new Error("Unexpected model call"); } },
      embedQuery: { async embedQuery() { calls++; return embedding; } },
    });
    check(findCandidates, "Expected Find Candidates");
    return findCandidates;
  }
  const findCards = service({ ...storage, vector: undefined });
  const findMixed = service(storage);
  const set = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  /** @type {FindCandidatesInput} */
  const input = { query: "notes", types: ["card"], intent: "current" };
  const disabledRead = () => findCards(set, { ...input, semantic: false });
  await disabledRead();
  const disabled = await disabledRead();
  equal(calls, 0, "Semantic-off reads do not embed");
  const enabled = await findCards(set, input);
  const cardCalls = calls;
  await findMixed(set, { ...input, types: ["memory", "card"] });
  equal(calls - cardCalls, 1, "The mixed read embeds once");
  equal(cardCalls, expectedCalls, "Card-only query embedding calls");
  if (expectedCalls === 0) equal(JSON.stringify(enabled), JSON.stringify(disabled), "The response matches the semantic-off bytes");
}

/** @param {Pick<ReadContractStorage, "uow" | "contextRead">} storage @param {Scope} scope
 * @param {{ model: string, vector: Float32Array }} embedding */
export async function checkWithheldCardVectorRow({ uow, contextRead }, scope, { model, vector }) {
  const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    check(contextRead?.cardVectorsStored && contextRead.cardVector, "Expected card vector ports");
    equal(await contextRead.cardVectorsStored(tx, readSet, {}), true, "The injected row passes the storage-only probe");
    const result = await contextRead.cardVector(tx, readSet, vector, model, 10, {});
    equal(result.rows, [], "The read screens the injected vector row");
    equal(result.coverage, { eligible: 0, embedded: 0, complete: true }, "A withheld payload does not enter semantic coverage");
  });
}
