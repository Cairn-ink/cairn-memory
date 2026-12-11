import { coreDigest, factIncarnationBody } from "@cairn-ink/core";
import { buildDocumentCard, cardPassageTexts, documentCardEmbeddingPayload, documentCardEmbeddingText,
  documentCardSearchText } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock } from "./context-assembly-cases.mjs";
import { cardVectorPayloadSamples } from "./context-read-card-vector-cases.mjs";
import { check, equal, rejects, row } from "./support.mjs";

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

/** @param {CaseContext} ctx @param {Tx} tx @param {ReturnType<CaseContext["scope"]>} scope
 * @param {string} text @param {"forget" | "edit"} [origin] */
async function writeCardTextFact(ctx, tx, scope, text, origin = "forget") {
  const fact = { ...scope, kind: /** @type {const} */ ("text"), origin, actionId: text.slice(0, 24),
    mode: /** @type {const} */ ("exact"), text: { digests: [await coreDigest(text)] } };
  return ctx.adapter.suppressions.writeFact(tx, fact, (await ctx.hash(factIncarnationBody(fact))).slice("sha256:".length));
}

/** @param {CaseContext} ctx */
function fixture(ctx) {
  const { contextRead, documentCards, raw, uow } = /** @type {ReadContractStorage} */ (ctx.adapter);
  check(documentCards?.embeddingBacklog && documentCards.putEmbedding && contextRead?.cardVector &&
    contextRead.cardVectorsStored && raw?.fenceSession, "Expected card embedding, Context Read and Raw ports");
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
  /** @param {string} id @param {{ scope?: typeof scope, title?: string, body?: string,
   * sentences?: Parameters<typeof put>[2]["sentences"], sourceMemories?: Parameters<typeof put>[2]["sourceMemories"] }} [overrides]
   * @param {Parameters<DocumentCardStore["put"]>[3]} [embedding] */
  async function manual(id, overrides, embedding) {
    const card = { id, scope, origin: /** @type {const} */ ("manual"), title: "Notes", body,
      contentHash: await ctx.hash(JSON.stringify([overrides?.title ?? "Notes", overrides?.body ?? body])), date: null,
      sourceMessage: null, sourceMemories: [], sentences: [], stale: [], ...overrides };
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
  const storedVectors = contextRead.cardVectorsStored.bind(contextRead);
  /** @param {Tx} tx */
  const stored = tx => storedVectors(tx, readSet, {});
  return { scope, readSet, write, read, list, manual, router, backlog, store, cardVector, put, fenceSession, putEmbedding, stored };
}

/** @param {CaseContext} ctx @param {ReturnType<typeof fixture>} f @param {(typeof cardVectorPayloadSamples)[number]} sample */
async function payloadCard(ctx, f, sample) {
  if (sample.passageEnd === undefined) return f.manual("card", { body: sample.body });
  const source = { client: "fixture", sessionId: "source", messageId: "turn" };
  const { client, sessionId, messageId } = source;
  const raw = ctx.adapter.raw;
  check(raw, "Expected the Raw port");
  const message = { id: messageId, role: /** @type {const} */ ("user"), content: "The notebook describes a wetland.", occurredAtMs: 1 };
  await f.write(tx => raw.archive(tx, { scope: f.scope, client, sessionId, eventId: "event", payloadDigest: "a".repeat(64) },
    [message]));
  const card = await f.manual("card", { body: sample.body, sentences: [{ start: 0, end: sample.passageEnd, source }] });
  equal(cardPassageTexts(card), [sample.body.slice(0, sample.passageEnd), card.title],
    "The forgotten text is exactly one payload passage");
  return card;
}

/** @type {readonly ConformanceCase[]} */
export const DOCUMENT_CARD_EMBEDDING_CASES = [
  {
    id: "T-DOCUMENT-CARD-EMBEDDING-1",
    title: "pages a bounded backlog in namespace and UTF-8 ID order and bounds over-cap texts",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      const project = ctx.scope("project\0other");
      const set = { owner: f.scope.owner, namespaces: [project.namespace, null], accessGenerations: [1, 1] };
      const short = await f.manual("\u{10000}");
      const atCap = "好".repeat(2086) + "x".repeat(1914);
      const exact = await f.manual("\uE000", { title: "é", body: atCap });
      const over = await f.manual("oversized", { title: "é", body: atCap.slice(0, -1) + "é" });
      await f.manual("first", { scope: project });
      await f.manual("not-in-read-set", { scope: ctx.scope("other") });
      const first = await f.backlog({ limit: 1 }, set);
      equal(first.cards.map(({ ref }) => ref.id), ["oversized"], "A text one UTF-8 byte over the cap is bounded, not skipped");
      equal(first.cards[0].text, documentCardEmbeddingText(over), "Return the byte-bounded embedding text");
      check(new TextEncoder().encode(first.cards[0].text).byteLength <= 8_176, "The bounded text fits the byte cap");
      check(first.cards[0].text.length < documentCardSearchText(over).length, "The bounded text is shorter than the search text");
      equal(first.skippedOverCap, 0, "Nothing is over the cap after bounding");
      equal(first.next, { namespace: null, id: "oversized" }, "Advance past the examined row");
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
      equal(documentCardEmbeddingPayload(card), [sent[0], content, ...card.sentences.map(({ start, end }) =>
        content.slice(start, end)), card.title], "The payload pairs capture's transmitted text with the full body and passages");
      check(embeddingText.length < documentCardSearchText(card).length, "The embedding head is shorter than the search text");
      const { cards, skippedOverCap } = await f.backlog();
      equal(cards.map(({ ref, text }) => [ref.id, text]), [[card.id, embeddingText]], "Sweep the long card for the new model");
      equal(skippedOverCap, 0, "Only the embedding head counts toward the byte cap");
      equal(cards.map(({ text }) => text), sent, "Capture and sweep send the same text");

      await f.write(tx => writeCardTextFact(ctx, tx, f.scope, documentCardEmbeddingPayload(card)[0]));
      sent.length = 0;
      const second = { ...selection, sessionId: "another-document", eventId: "save-again" };
      equal((await service.enqueueCapture(f.scope, { ...second, messages })).status, "accepted", "The whole turn still qualifies");
      equal((await service.runCapture(f.scope, second)).status, "done", "Capture completes with a withheld embedding");
      equal(sent, [], "Capture screens the exact composed payload before sending");
      equal((await f.list()).length, 2, "Capture still keeps the card");
    },
  },
  {
    id: "T-DOCUMENT-CARD-EMBEDDING-5",
    title: "bounds a long card whose unit-bounded head exceeds the UTF-8 cap",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      const card = await f.manual("wide-head", { body: "好".repeat(4_500) });
      check(new TextEncoder().encode(documentCardSearchText({ title: card.title, body: card.body.slice(0, 4_000) })).byteLength > 8_176,
        "The 4,000-unit head alone exceeds the byte cap");
      const { cards, skippedOverCap } = await f.backlog();
      equal(cards.map(({ text }) => text), [documentCardEmbeddingText(card)], "Return the byte-bounded head");
      check(new TextEncoder().encode(cards[0].text).byteLength <= 8_176, "The returned head fits the byte cap");
      equal(skippedOverCap, 0, "A bounded head is never skipped");
    },
  },
  ...cardVectorPayloadSamples.flatMap((sample, i) => /** @type {ConformanceCase[]} */ ([
    {
      id: `T-DOCUMENT-CARD-EMBEDDING-${6 + i * 3}`,
      title: `keeps ${sample.name} out of the backlog and over-cap count after a text forget`,
      needs, requests,
      async run(ctx) {
        const f = fixture(ctx);
        const card = await payloadCard(ctx, f, sample);
        const before = await f.backlog();
        equal(before.cards.length + before.skippedOverCap, 1, "The card is a candidate before forget");
        await f.write(tx => writeCardTextFact(ctx, tx, f.scope, sample.text(card)));
        equal(await f.backlog(), { cards: [], skippedOverCap: 0, next: null }, "Never offer or count a withheld payload");
      },
    },
    {
      id: `T-DOCUMENT-CARD-EMBEDDING-${7 + i * 3}`,
      title: `rejects a pending write of ${sample.name} after a text forget`,
      needs, requests,
      async run(ctx) {
        const f = fixture(ctx);
        const card = await payloadCard(ctx, f, sample);
        await f.write(async tx => {
          await writeCardTextFact(ctx, tx, f.scope, sample.text(card));
          equal(await f.putEmbedding(tx, f.scope, { id: card.id, scope: f.scope, bodyRevision: 1 },
            card.contentHash, { ...target, vector }), "hidden", "The write sees the text forget in its own transaction");
          equal(await f.stored(tx), false, "No vector was written");
        });
      },
    },
    {
      id: `T-DOCUMENT-CARD-EMBEDDING-${8 + i * 3}`,
      title: `erases stored vectors for ${sample.name} inside the text forget transaction`,
      needs, requests,
      async run(ctx) {
        const f = fixture(ctx);
        const card = await payloadCard(ctx, f, sample);
        equal(await f.store({ id: card.id, scope: f.scope, bodyRevision: 1 }, card.contentHash), "stored", "Seed a current vector");
        await f.write(async tx => {
          await writeCardTextFact(ctx, tx, f.scope, "Glaciers flow between mountains.");
          equal(await f.stored(tx), true, "An unrelated forget leaves the vector stored");
          const result = await f.cardVector(tx, f.readSet, vector, model, 10, {});
          equal(result.rows.map(({ ref }) => ref.id), [card.id], "The unrelated forget leaves the vector usable");
          await writeCardTextFact(ctx, tx, f.scope, sample.text(card));
          equal(await f.stored(tx), false, "The forget transaction has physically removed the vector");
        });
        equal(await f.read(f.stored), false, "The erasure commits with the fact");
      },
    },
  ])),
  ...cardVectorPayloadSamples.map((sample, i) => /** @satisfies {ConformanceCase} */ ({
    id: `T-DOCUMENT-CARD-EMBEDDING-${15 + i}`,
    title: `keeps lexical visibility for ${sample.name} without using its vector`,
    needs: [...needs, "semanticRetrieval"],
    requests,
    async run(ctx) {
      const f = fixture(ctx);
      const card = await payloadCard(ctx, f, sample);
      const storage = { name: "conformance", ...ctx.adapter };
      const memory = await row(ctx, "Herons wade in the shallows.");
      await f.write(tx => storage.memories.insert(tx, f.scope, { ...memory, embedding: { model, vector } }, [], 1));
      equal(await f.store({ id: card.id, scope: f.scope, bodyRevision: 1 }, card.contentHash), "stored", "Seed a current vector");
      /** @param {boolean} mixed */
      const find = mixed => {
        const { findCandidates } = createMemoryService({
          storage: mixed ? storage : { ...storage, vector: undefined },
          clock: assemblyClock(() => 0), config: {}, gate: { async assertOpen() {} },
          tokens: { countTokens: () => 1 },
          embedQuery: { async embedQuery() { return { model, vector }; } },
        });
        check(findCandidates, "Expected Find Candidates");
        return findCandidates(f.readSet, { query: "notes", intent: "current", semantic: true,
          types: mixed ? ["memory", "card"] : ["card"] });
      };
      const before = await find(false);
      const original = before.items.find(({ ref }) => ref.id === card.id);
      check(original?.channels.lexical && original.channels.semantic, "The card starts visible in both channels");
      await f.write(tx => writeCardTextFact(ctx, tx, f.scope, sample.text(card)));
      for (const mixed of [false, true]) {
        const after = await find(mixed);
        const retained = after.items.find(({ ref }) => ref.id === card.id);
        equal(retained?.channels.lexical, original.channels.lexical, "The lexical result is unchanged");
        equal(retained?.channels.semantic, null, "The forgotten payload cannot supply a semantic hit");
        if (mixed) check(after.items.some(({ ref, channels }) => ref.type === "memory" && channels.semantic),
          "The mixed semantic read still uses the Memory vector");
      }
    },
  })),
  {
    id: "T-DOCUMENT-CARD-EMBEDDING-18",
    title: "withholds a normalized embedding payload under an edit-origin text fact",
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      await f.write(tx => writeCardTextFact(ctx, tx, f.scope, "ＮＯＴＥＳ   PETRELS NAVIGATE THE OPEN OCEAN.", "edit"));
      const card = await f.manual("card", undefined, { model, vector });
      equal(await f.read(f.stored), false, "The initial card write did not persist the withheld vector");
      equal((await f.backlog()).cards, [], "The backlog also screens edit-origin facts");
      equal((await f.list()).map(({ id }) => id), [card.id], "The edit fact did not hide the card");
    },
  },
  ...(["fact", "archive", "import", "purge"]).map((operation, i) => /** @satisfies {ConformanceCase} */ ({
    id: `T-DOCUMENT-CARD-EMBEDDING-${19 + i}`,
    title: `erases a source-linked card vector when ${operation} records a source denial`,
    needs, requests,
    async run(ctx) {
      const f = fixture(ctx);
      const { raw, memories } = ctx.adapter;
      check(raw?.importArchive && raw.purgeWithheld, "Expected Raw import and purge");
      const importArchive = raw.importArchive.bind(raw);
      const purge = raw.purgeWithheld.bind(raw);
      const session = { client: "fixture", sessionId: "source" };
      const forgotten = "A seal swims past the harbor.";
      const message = { id: "turn", role: /** @type {const} */ ("user"), occurredAtMs: 1,
        content: operation === "purge" ? forgotten : forgotten + "\nBehind it, a boat approaches." };
      const key = { ...session, scope: f.scope, eventId: "archive", payloadDigest: "a".repeat(64) };
      const memory = await row(ctx, "Marine animals were seen beside a boat.");
      const receipt = { ...session, messageId: message.id, role: message.role, occurredAtMs: message.occurredAtMs };
      const { id, revision } = await f.write(tx => memories.insert(tx, f.scope, memory, [receipt], 1));
      if (operation === "fact" || operation === "purge") await f.write(tx => raw.archive(tx, key, [message]));
      const card = await f.manual("source-linked", { sourceMemories: [{ id, revision }] });
      const ref = { id: card.id, scope: f.scope, bodyRevision: 1 };
      equal(await f.store(ref, card.contentHash), "stored", "A visible linked memory permits a vector");
      if (operation === "archive") {
        await f.write(tx => writeCardTextFact(ctx, tx, f.scope, forgotten));
      }
      await f.write(async tx => {
        equal(await f.stored(tx), true, "The card still has a vector before the source denial");
        if (operation === "fact") {
          await writeCardTextFact(ctx, tx, f.scope, forgotten);
        } else if (operation === "archive") {
          equal(await raw.archive(tx, key, [message]), { archived: 1 }, "Archive retains the source and records a denial");
        } else if (operation === "import") {
          equal(await importArchive(tx, f.scope, session, [message], { withheld: [0] }),
            { archived: 0, existing: 0, withheld: 1 }, "An ordinary withheld position does not record a denial");
          equal(await f.stored(tx), true, "Only a forgotten position erases the vector");
          equal(await importArchive(tx, f.scope, session, [message], { withheld: [0], forgotten: [0] }),
            { archived: 0, existing: 0, withheld: 1 }, "A forgotten position records a denial without storing a Raw row");
        } else {
          const fact = { ...f.scope, kind: /** @type {const} */ ("text"), origin: /** @type {const} */ ("forget"),
            actionId: "purge", mode: /** @type {const} */ ("exact"), text: { digests: [await coreDigest(forgotten)] } };
          const incarnation = (await ctx.hash(factIncarnationBody(fact))).slice("sha256:".length);
          const counts = await purge(tx, f.scope, [{ fact, incarnation, factId: "purge", epoch: 1n, createdAtMs: 1 }]);
          equal(counts.rawDeleted, 1, "The purge records a source denial without writing a new suppression fact");
        }
        equal(await f.stored(tx), false, "The source denial and vector erasure share a transaction");
        equal(await f.putEmbedding(tx, f.scope, ref, card.contentHash, { ...target, vector }), "hidden",
          "A later write sees the source denial");
      });
      equal(await f.read(f.stored), false, "Vector erasure commits with the denial");
      equal((await f.backlog()).cards, [], "The denied source stays out of the backlog");
      equal((await f.read(tx => f.cardVector(tx, f.readSet, vector, model, 10, {}))).rows, [],
        "The denied source cannot yield a vector hit");
    },
  })),
];
