import { buildDocumentCard, documentCardEmbeddingText, documentCardSearchText } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock } from "./context-assembly-cases.mjs";
import { check, equal, rejects } from "./support.mjs";

/** @import { ConformanceCase, CaseContext } from "./index.d.mts" */
/** @import { ContextReadSet, DocumentCardEmbeddingCursor, DocumentCardEmbeddingRef, DocumentCardSession, DocumentCardStore,
 * ReadContractStorage, Tx } from "@cairn-ink/core/ports" */

const model = "sweep-model";
const vector = Float32Array.of(1, 0);
const target = { model, dimensions: vector.length };
const body = "Petrels navigate the open ocean.";
/** @type {ConformanceCase["needs"]} */
const needs = ["documentCards", "contextRead", "rawArchive"];
const requests = { documentCardSearch: true };

/** @param {CaseContext} ctx */
function fixture(ctx) {
  const { contextRead, documentCards, raw, uow } = /** @type {ReadContractStorage} */ (ctx.adapter);
  check(documentCards?.embeddingBacklog && documentCards.putEmbedding && contextRead?.cardVector &&
    raw?.fenceSession, "Expected card embedding, Context Read and Raw ports");
  const embeddingBacklog = documentCards.embeddingBacklog.bind(documentCards);
  const putEmbedding = documentCards.putEmbedding.bind(documentCards);
  const put = documentCards.put.bind(documentCards);
  const cardVector = contextRead.cardVector.bind(contextRead);
  const archive = raw.archive.bind(raw);
  const fenceSession = raw.fenceSession.bind(raw);
  const scope = ctx.scope(null);
  /** @type {ContextReadSet} */
  const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  /** @template T @param {(tx: Tx) => Promise<T>} work */
  const write = work => uow.run(scope.owner, { pauseLock: true }, work);
  /** @template T @param {(tx: Tx) => Promise<T>} work */
  const read = work => uow.run(scope.owner, { readOnly: true }, work);
  const list = () => read(tx => documentCards.list(tx, scope));
  /** @param {DocumentCardEmbeddingRef} ref @param {string} contentHash */
  const store = (ref, contentHash, embedding = { ...target, vector }) =>
    write(tx => putEmbedding(tx, ref.scope, ref, contentHash, embedding));
  /** @param {Partial<typeof target & { limit: number, after: DocumentCardEmbeddingCursor | null }>} [options]
   * @param {ContextReadSet} [set] */
  const backlog = (options, set = readSet) => read(tx => embeddingBacklog(tx, set, { ...target, limit: 24, ...options }));
  /** @param {string} id @param {{ scope?: typeof scope, title?: string, body?: string }} [overrides]
   * @param {Parameters<DocumentCardStore["put"]>[3]} [embedding] */
  async function manual(id, overrides, embedding) {
    const card = { id, scope, origin: /** @type {const} */ ("manual"), title: "Notes", body, ...overrides,
      contentHash: await ctx.hash(JSON.stringify([overrides?.title ?? "Notes", overrides?.body ?? body])), date: null,
      sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
    await write(tx => put(tx, card.scope, card, embedding));
    return card;
  }
  async function router() {
    const source = { client: "fixture", sessionId: "source", messageId: "turn" };
    const message = { id: source.messageId, role: /** @type {const} */ ("user"), content: body, occurredAtMs: 1 };
    const { client, sessionId } = source;
    await write(tx => archive(tx, { scope, client, sessionId, eventId: "event", payloadDigest: "a".repeat(64) }, [message]));
    const canonicalSessionKey = ctx.harness.hashSessionKey?.(client, sessionId) ?? sessionId;
    const { card } = await buildDocumentCard(message, { scope, client, canonicalSessionKey });
    check(card, "Expected a routed card");
    const record = { id: card.id, scope, origin: /** @type {const} */ ("router"),
      title: card.title, body: card.body, contentHash: await ctx.hash(card.body), date: card.date, sourceMessage: source,
      sourceMemories: [], sentences: [], stale: [] };
    await write(tx => put(tx, scope, record));
    return record;
  }
  return { scope, readSet, write, read, list, manual, router, backlog, store, cardVector, put, fenceSession, putEmbedding };
}

/** @type {readonly ConformanceCase[]} */
export const DOCUMENT_CARD_EMBEDDING_CASES = [
  {
    id: "T-DOCUMENT-CARD-EMBEDDING-1",
    title: "pages a bounded backlog in namespace and UTF-8 ID order and counts over-cap texts",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      const project = ctx.scope("project\0other");
      const set = { owner: f.scope.owner, namespaces: [project.namespace, null], accessGenerations: [1, 1] };
      const short = await f.manual("\u{10000}");
      const atCap = "好".repeat(2086) + "x".repeat(1914);
      const exact = await f.manual("\uE000", { title: "é", body: atCap });
      await f.manual("oversized", { title: "é", body: atCap.slice(0, -1) + "é" });
      await f.manual("first", { scope: project });
      await f.manual("not-in-read-set", { scope: ctx.scope("other") });
      const first = await f.backlog({ limit: 1 }, set);
      equal(first.cards, [], "An over-cap row consumes its place in the sweep");
      equal(first.skippedOverCap, 1, "Count an embedding text one UTF-8 byte over the cap");
      equal(first.next, { namespace: null, id: "oversized" }, "Advance past an over-cap row");
      const second = await f.backlog({ limit: 2, after: first.next }, set);
      equal(second.cards.map(({ ref }) => ref.id), ["\uE000", "\u{10000}"], "Use UTF-8 order within the personal scope");
      equal(second.cards[0], { ref: { scope: f.scope, id: exact.id, bodyRevision: 1 }, contentHash: exact.contentHash,
        text: documentCardSearchText(exact) }, "Keep the full text of a 4,000-unit body at the byte cap");
      equal(second.cards[1].text, documentCardSearchText(short), "Keep the full text of a short card");
      equal(second.skippedOverCap, 0, "Skipped rows do not recur in later pages");
      const last = await f.backlog({ limit: 1, after: second.next }, set);
      equal(last.cards.map(({ ref }) => [ref.scope, ref.id]), [[project, "first"]], "Continue in the next visible namespace");
      equal(last.next, null, "The last examined card exhausts the sweep");
    },
  },
  {
    id: "T-DOCUMENT-CARD-EMBEDDING-2",
    title: "checks exact body identity and delivers swept embeddings to the card vector channel",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      await f.manual("card", undefined, { model, vector: [0, 0] });
      const [before] = (await f.backlog()).cards;
      check(before, "A zero vector is unusable");
      await f.manual("card", { body: "The updated notebook records a distant headland." });
      equal(await f.store(before.ref, before.contentHash), "stale", "Reject an outdated body");
      const [current] = (await f.backlog()).cards;
      equal(current.ref.bodyRevision, before.ref.bodyRevision + 1, "Return the current body revision");
      equal(await f.store(current.ref, before.contentHash), "stale", "Check the supplied hash even at the current revision");
      equal(await f.store({ ...current.ref, bodyRevision: before.ref.bodyRevision },
        current.contentHash), "stale", "Check the supplied revision even at the current hash");
      await rejects(() => f.store(current.ref, current.contentHash, { ...target, dimensions: 3, vector }), "invalid_input");
      await rejects(() => f.store(current.ref, current.contentHash, { ...target, model: "", vector }), "invalid_input");
      await rejects(() => f.store(current.ref, current.contentHash, { ...target, vector: Float32Array.of(NaN, 0) }), "invalid_input");
      equal(await f.store(current.ref, current.contentHash), "stored", "Write a current vector");
      equal((await f.backlog()).cards, [], "A current vector clears the backlog");
      equal((await f.backlog({ model: "other-model" })).cards, [current], "A different model needs a vector");
      equal((await f.backlog({ dimensions: 3 })).cards, [current], "A different dimension count needs a vector");
      equal(await f.store(current.ref, current.contentHash, { ...target, model: "other-model", vector }), "stored",
        "A second model gets its own vector");
      equal((await f.backlog()).cards, [], "The first model still has its vector");
      const result = await f.read(tx => f.cardVector(tx, f.readSet, vector, model, 10, {}));
      equal(result.rows.map(({ ref, distance }) => [ref.id, ref.bodyRevision, distance]),
        [[current.ref.id, current.ref.bodyRevision, 0]], "Context Read ranks the swept vector");
      equal(result.coverage, { eligible: 1, embedded: 1, complete: true }, "A swept vector completes coverage");
    },
  },
  {
    id: "T-DOCUMENT-CARD-EMBEDDING-3",
    title: "rechecks the live source fence before storing a swept vector",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      const record = await f.router();
      const [card] = (await f.backlog()).cards;
      check(card, "The live source exposes its card before forget");
      await f.write(async tx => {
        await f.fenceSession(tx, f.scope, record.sourceMessage);
        equal((await f.put(tx, f.scope, record)).status, "unchanged",
          "The raw source fence did not tombstone the stored card");
        equal(await f.putEmbedding(tx, f.scope, card.ref, card.contentHash, { ...target, vector }), "hidden",
          "A source forget in the same transaction wins over a pending embedding");
      });
      equal((await f.backlog()).cards, [], "An active card with a forgotten source stays out of the backlog");
      equal((await f.read(tx => f.cardVector(tx, f.readSet, vector, model, 10, {}))).rows, [],
        "A forgotten source produces no vector hit");
    },
  },
  {
    id: "T-DOCUMENT-CARD-EMBEDDING-4",
    title: "sweeps a long card with the same embedding text capture sends",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      const selection = { client: "fixture", sessionId: "document", eventId: "save" };
      const content = "Remember this field guide.\n" + "Look for tracks beside the stream.\n".repeat(260).trimEnd();
      const messages = [{ id: "guide", role: /** @type {const} */ ("user"), content, occurredAtMs: 1 }];
      /** @type {string[]} */
      const sent = [];
      const service = createMemoryService({
        storage: { name: "conformance", ...ctx.adapter },
        clock: assemblyClock(), config: { documentCards: { enabled: true } },
        ...(ctx.harness.hashSessionKey && { documentCardSessionKey: (/** @type {DocumentCardSession} */ { client, sessionId }) =>
          ctx.harness.hashSessionKey?.(client, sessionId) ?? null }),
        model: null, gate: { async assertOpen() {} }, tokens: { countTokens: () => 1 },
        embedder: { ...target, model: "capture-model", async embed(texts) {
          sent.push(...texts);
          return texts.map(() => vector);
        } },
      });
      equal((await service.enqueueCapture(f.scope, { ...selection, messages })).status, "accepted", "Admit the long document");
      equal((await service.runCapture(f.scope, selection)).status, "done", "Capture the long document");
      const [card] = await f.list();
      check(card, "Expected a card from capture");
      equal(card.body, content, "Capture keeps the full body");
      const embeddingText = documentCardEmbeddingText(card);
      check(embeddingText.length < documentCardSearchText(card).length, "The embedding head is shorter than the search text");
      const { cards, skippedOverCap } = await f.backlog();
      equal(cards.map(({ ref, text }) => [ref.id, text]), [[card.id, embeddingText]], "Sweep the long card for the new model");
      equal(skippedOverCap, 0, "Only the embedding head counts toward the byte cap");
      equal(cards.map(({ text }) => text), sent, "Capture and sweep send the same text");
    },
  },
  {
    id: "T-DOCUMENT-CARD-EMBEDDING-5",
    title: "counts and skips a long card whose embedding head exceeds the UTF-8 cap",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      const card = await f.manual("wide-head", { body: "好".repeat(4_500) });
      check(new TextEncoder().encode(documentCardEmbeddingText(card)).byteLength > 8_176,
        "The embedding head itself exceeds the byte cap");
      const { cards, skippedOverCap } = await f.backlog();
      equal(cards, [], "An over-cap embedding head is never returned");
      equal(skippedOverCap, 1, "Count the skipped embedding head");
    },
  },
];
