import { CoreError, coreDigest } from "@cairn-ink/core";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "./context-assembly-cases.mjs";
import { caught, check, equal, isCoreErrorShape, rejects, row } from "./support.mjs";

/** @import { CallOptions, CaptureMessage, ContextReadSet, DocumentCardRecord, DocumentCardSourceMessage, ReadContractStorage, Receipt,
 * Scope, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

const query = "west dome";
const client = "fixture";
const notice = "Some items were omitted.";
const needs = /** @type {ConformanceCase["needs"]} */ (["contextRead", "documentCards", "rawArchive"]);

/** @param {CaseContext} ctx @param {{ scope?: Scope, client?: string, sessionId?: string, namespaces?: Scope["namespace"][],
 * count?: typeof fixtureCount, semantic?: boolean, withoutSessionPort?: boolean }} [options] */
async function fixture(ctx, options = {}) {
  const scope = options.scope ?? ctx.scope(null);
  const storage = /** @type {ReadContractStorage<StoredDocumentCardRecord> & {
   * hashSessionKey?: (scope: Scope, client: string, sessionId: string) => string }} */ (ctx.adapter);
  const { contextRead, raw, documentCards, uow } = storage;
  check(contextRead && raw && documentCards?.purgeById && raw.recordForgottenImportSources, "Expected read and Raw ports");
  const readStore = contextRead;
  const lexical = readStore.lexical.bind(readStore);
  const archiveRaw = raw.archive.bind(raw);
  const put = documentCards.put.bind(documentCards);
  const purge = documentCards.purgeById.bind(documentCards);
  const deny = raw.recordForgottenImportSources.bind(raw);
  const visibilityInputs = documentCards.visibilityInputs?.bind(documentCards);
  const session = { client: options.client ?? client, sessionId: options.sessionId ?? crypto.randomUUID() };
  const namespaces = options.namespaces ?? [scope.namespace];
  /** @type {ContextReadSet} */
  const set = { owner: scope.owner, namespaces, accessGenerations: namespaces.map(() => 7) };
  /** @type {string | undefined} */
  let purgeAfterHydration;
  /** @type {{ cardText: string, forget: () => Promise<void>, packed: boolean } | undefined} */
  let forgetBeforeDelivery;
  /** @type {{ memoryId: string, cardId: string } | undefined} */
  let extraAssociation;
  let hydrated = false, mixedFinds = 0, monotonic = 0, embedCalls = 0;
  /** @type {(() => void) | undefined} */
  let stopRanking;
  /** @type {(() => Promise<void>) | undefined} */
  let afterRanking;
  /** @typedef {"index_unavailable" | "evidence_unavailable"} RankingFailure */
  /** @type {RankingFailure | undefined} */
  let failRanking;
  let rankedThisRead = false;
  const embedding = { model: "fixture", vector: Float32Array.of(1) };
  const hookedCards = new Proxy(documentCards, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === "cardsForMemorySessions") {
      if (options.withoutSessionPort) return;
      if (typeof value === "function") {
        return async (/** @type {unknown[]} */ ...args) => {
          hydrated = true;
          const associations = await value.apply(target, args);
          return extraAssociation ? [...associations, extraAssociation] : associations;
        };
      }
    }
    return typeof value === "function" ? value.bind(target) : value;
  } });
  /** @type {typeof uow} */
  const hookedUow = { run(owner, options, work) {
    if (afterRanking && rankedThisRead) {
      // The mixed ranking's transaction has closed; the next one hydrates its picks.
      const edit = afterRanking;
      afterRanking = undefined;
      return edit().then(() => uow.run(owner, options, work));
    }
    if (forgetBeforeDelivery?.packed) {
      check(options.readOnly, "The selected card must be followed by a read transaction");
      const { forget } = forgetBeforeDelivery;
      forgetBeforeDelivery = undefined;
      return forget().then(() => uow.run(owner, options, work));
    }
    if (purgeAfterHydration !== undefined && hydrated) {
      const id = purgeAfterHydration;
      purgeAfterHydration = undefined;
      return uow.run(owner, { pauseLock: true }, tx => purge(tx, scope, id, "fixture purge"))
        .then(() => uow.run(owner, options, work));
    }
    return uow.run(owner, options, work);
  } };
  /** @param {boolean} enabled */
  function service(enabled) {
    const deps = {
      storage: { ...storage, documentCards: hookedCards, uow: hookedUow, contextRead: { ...readStore,
        async lexical(/** @type {Parameters<typeof lexical>} */ ...args) {
          if (args[2].types.includes("card")) {
            mixedFinds++;
            rankedThisRead = true;
            stopRanking?.();
            if (failRanking !== undefined) {
              const code = failRanking;
              failRanking = undefined;
              throw new CoreError(code);
            }
          }
          return lexical(...args);
        },
      } },
      config: {}, model: null, embedder: null, gate: { async assertOpen() {} },
      tokens: { countTokens: () => 0 }, clock: { ...assemblyClock(() => monotonic), nowMs: () => 1000 },
      contextReadFormat: (/** @type {Parameters<typeof formatAssembly>[0]} */ value) => {
        const formatted = formatAssembly(value);
        if (hydrated && forgetBeforeDelivery && value.items.some(item => "ref" in item && typeof item.ref === "string") &&
            formatted.includes(forgetBeforeDelivery.cardText)) forgetBeforeDelivery.packed = true;
        return formatted;
      },
      contextReadCounter: { count: options.count ?? fixtureCount },
      ...(options.semantic && { embedQuery: { async embedQuery() { embedCalls++; return embedding; } } }),
      ...(enabled && { contextReadLinkedCards: /** @type {const} */ ("session") }),
    };
    const api = createMemoryService(deps);
    check(api.readContext && api.fetchEvidence, "Expected Context Read entries");
    return { readContext: api.readContext, fetchEvidence: api.fetchEvidence };
  }
  const on = service(false), selected = service(true);
  /** @template T @param {Scope} target @param {(tx: Tx) => Promise<T>} work */
  const write = (target, work) => uow.run(target.owner, { pauseLock: true }, work);
  /** @param {string} text @param {Pick<Receipt, "client" | "sessionId">} address @param {Scope} target
   * @param {number} date @param {string} [messageId] */
  async function archive(text, address, target, date, messageId = crypto.randomUUID()) {
    const source = { ...address, messageId };
    /** @type {CaptureMessage} */
    const message = { id: messageId, content: text, role: "user", occurredAtMs: date };
    const key = { ...address, scope: target, eventId: crypto.randomUUID(), payloadDigest: (await ctx.hash(text)).slice(7) };
    equal((await write(target, tx => archiveRaw(tx, key, [message]))).archived, 1, "Archived the fixture turn");
    return { source, message, key };
  }
  /** @param {string} text */
  async function memory(text, address = session, date = 60_000) {
    const { source, message } = await archive(text, address, scope, date);
    const input = await row(ctx, text);
    return write(scope, tx => storage.memories.insert(tx, scope, options.semantic ? { ...input, embedding } : input,
      [{ ...source, role: message.role, excerpt: text, occurredAtMs: date }], date));
  }
  /** @param {string} body @param {{ address?: typeof session, target?: Scope, title?: string,
   * messageId?: string, date?: number, sentences?: StoredDocumentCardRecord["sentences"] }} [fields] */
  async function card(body, fields = {}) {
    const { address = session, target = scope, date = 180_000 } = fields;
    const turn = await archive(body, address, target, date, fields.messageId);
    const { card: built } = await buildDocumentCard(turn.message, { scope: target, client: address.client,
      canonicalSessionKey: storage.hashSessionKey?.(target, address.client, address.sessionId) ?? address.sessionId });
    check(built, "Expected a routed card");
    /** @type {StoredDocumentCardRecord} */
    const record = { id: built.id, date, body, title: fields.title ?? built.title, scope: target,
      contentHash: (await ctx.hash(body)).slice(7), origin: "router", sourceMessage: turn.source,
      sourceMemories: [], sentences: fields.sentences ?? [], stale: [], amendments: [] };
    equal((await write(target, tx => put(tx, target, record))).status, "inserted", "Inserted the unlinked card");
    return { ...turn, record };
  }
  /** @param {string} body */
  async function sourceFreeCard(body) {
    const id = (await ctx.hash(body)).slice(7);
    equal((await write(scope, tx => put(tx, scope, { id, date: 180_000, title: "West dome", body, scope,
      contentHash: id, origin: "manual", sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
    }))).status, "inserted", "Inserted a card with no source of any kind");
    return id;
  }
  const compact = /** @type {const} */ ({ query, types: ["memory", "card"], intent: "current", semantic: options.semantic ?? false, raw: false,
    representation: "context-compact-v2", includeCardFetchRefs: true });
  /** @param {"on" | "session"} [mode] @param {CallOptions} [options] */
  const read = (mode = "session", options) => {
    hydrated = false;
    rankedThisRead = false;
    return (mode === "on" ? on : selected).readContext(set, compact, options);
  };
  const mixed = () => on.readContext(set, { query, types: ["memory", "card"], intent: "current", semantic: options.semantic ?? false, raw: false,
    budget: { maxItems: 24 } });
  /** @param {string} ref @param {string} [cursor] */
  const fetch = (ref, cursor) => selected.fetchEvidence(set, { ref, ...(cursor && { cursor }) });
  /** @param {Scope} target @param {DocumentCardSourceMessage} source @param {CaptureMessage} message */
  async function denySource(target, source, message) {
    equal((await write(target, tx => deny(tx, target, source, [message], { forgotten: [0] }))).denied, 1, "Recorded a Raw address denial");
  }
  /** @param {Scope} target @param {string} content */
  async function forgetText(target, content) {
    await ctx.harness.seedFact(target.owner, { ...target, kind: "text", origin: "forget", actionId: crypto.randomUUID(),
      mode: "exact", text: { digests: [await coreDigest(content, null)] } });
  }
  /** @param {string} cardId @param {DocumentCardRecord["sourceMemories"]} sources */
  async function link(cardId, sources) {
    check(documentCards?.linkMemories, "Expected direct card linking");
    const attach = documentCards.linkMemories.bind(documentCards);
    equal((await write(scope, tx => attach(tx, scope, cardId, sources))).status, "linked", "Created the direct link");
  }
  return { scope, session, memory, card, sourceFreeCard, archive, read, mixed, fetch, denySource, forgetText, write, raw,
    /** @param {string} id */
    async strictProof(id) {
      check(visibilityInputs, "Expected the existing card visibility proof");
      const [input] = await uow.run(scope.owner, { readOnly: true }, tx =>
        visibilityInputs(tx, scope, [{ type: "card", namespace: scope.namespace, id }], { linkedCardProof: "ref" }));
      return input?.sourceWithheld === false;
    },
    generations: () => uow.run(scope.owner, { readOnly: true }, tx => readStore.snapshotState(tx, set, ["memory", "card"])),
    /** @param {string} memoryId @param {string} cardId */
    addAssociation(memoryId, cardId) { extraAssociation = { memoryId, cardId }; },
    /** @param {string} cardText @param {() => Promise<void>} forget */
    forgetWhenPacked(cardText, forget) { forgetBeforeDelivery = { cardText, forget, packed: false }; },
    forgetPending: () => forgetBeforeDelivery !== undefined,
    /** @param {string} snapshot */
    fetchSnapshot: snapshot => selected.fetchEvidence(set, { snapshot }),
    /** @param {string} snapshot */
    fetchOnSnapshot: snapshot => on.fetchEvidence(set, { snapshot }),
    /** @param {string} ref */
    fetchOn: ref => on.fetchEvidence(set, { ref }),
    mixedFinds: () => mixedFinds,
    embedCalls: () => embedCalls,
    link,
    stopRanking(action = () => { monotonic = 1001; }) { stopRanking = action; },
    /** @param {string} id */
    purgeOnNextRead(id) { purgeAfterHydration = id; },
    /** @param {StoredDocumentCardRecord} record */
    replaceAfterRanking(record) {
      afterRanking = async () => {
        equal((await write(record.scope, tx => put(tx, record.scope, record))).status, "replaced", "Replaced the ranked card");
      };
    },
    replacePending: () => afterRanking !== undefined,
    /** @param {RankingFailure} code */
    failNextRanking(code) { failRanking = code; },
    failurePending: () => failRanking !== undefined,
    purgePending: () => purgeAfterHydration !== undefined,
  };
}

/** @param {{ diagnostics: { items: readonly { ref: { type: string, id: string } }[] } }} result */
const cardIds = result => result.diagnostics.items.filter(({ ref }) => ref.type === "card").map(({ ref }) => ref.id);
/** @param {{ assembly: { items: readonly object[] } }} result */
const signed = result => result.assembly.items.flatMap(item => "ref" in item && typeof item.ref === "string" ? [item.ref] : []);
/** @param {Awaited<ReturnType<typeof fixture>>} f */
async function firstRef(f) {
  const found = signed(await f.read());
  equal(found.length, 1, "Expected one ref before the write");
  return found[0];
}

const text = "West dome\nThe shutters open at dusk.";
const privateExcerpt = "The shutters open at dusk.";
const sentenceTurn = "Night shift entry. " + privateExcerpt;

/** @param {CaseContext} ctx @param {boolean} sentenceSource */
async function lineageFixture(ctx, sentenceSource) {
  const rootScope = ctx.scope(null);
  const f = await fixture(ctx, { scope: ctx.scope("project\0" + crypto.randomUUID()) });
  await f.memory("The west dome contains the telescope.");
  const root = await f.archive(sentenceSource ? sentenceTurn : text, { client, sessionId: crypto.randomUUID() }, rootScope, 180_000);
  await f.write(rootScope, tx => f.raw.recordLineage(tx, root.key, [root.message]));
  const sentence = sentenceSource
    ? await f.archive(sentenceTurn, { client, sessionId: crypto.randomUUID() }, f.scope, 180_000, root.message.id) : undefined;
  const candidate = await f.card(text, sentence
    ? { sentences: [{ source: sentence.source, start: text.indexOf(privateExcerpt), end: text.length }] }
    : { messageId: root.message.id });
  return { f, candidate, sentence,
    async forget() {
      const removed = await f.write(rootScope, tx => f.raw.deleteConversation(tx, rootScope, root.source));
      equal(removed.rawDeleted, 1, "Forgot the exact Raw lineage root");
    },
  };
}

/** @param {"intact" | "forgotten" | "denied"} rootState @returns {ConformanceCase} */
function secondSource(rootState) {
  return {
    id: `T-SESSION-CARDS-SECOND-SOURCE-${rootState.toUpperCase()}`,
    title: `requires both Raw sources when the second source is ${rootState}`, needs,
    async run(ctx) {
      const { f, candidate, sentence, forget } = await lineageFixture(ctx, true);
      const { id } = candidate.record;
      check(sentence, "Expected a second Raw source independent of the source message");
      if (rootState === "forgotten") await forget();
      // The exact fact records a denial for the whole Raw turn. The card and
      // its primary source contain only the cited sentence from that turn.
      if (rootState === "denied") await f.forgetText(f.scope, sentence.message.content);
      const visible = rootState === "intact";
      equal(await f.strictProof(id), visible, "Strict proof covers the sentence independently of candidate filtering");
      const result = await f.read();
      equal(cardIds(result), visible ? [id] : [], "Delivery agrees with the strict proof");
      equal(signed(result).length, Number(visible), "Only the intact card gets a ref");
      equal(result.assembly.omissions, undefined, "A withheld card does not support a notice");
    },
  };
}

/** @param {string} id @param {string} title
 * @param {(ctx: CaseContext, f: Awaited<ReturnType<typeof fixture>>, candidate: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["card"]>>) => Promise<void>} hide
 * @param {Parameters<typeof fixture>[1]} [options] @returns {ConformanceCase} */
function privacy(id, title, hide, options) {
  return {
    id, title, needs,
    async run(ctx) {
      const f = await fixture(ctx, options);
      await f.memory("The west dome contains the telescope.");
      const candidate = await f.card(text);
      const ref = await firstRef(f);
      equal((await f.fetch(ref)).page.text, text, "The initial ref redeems");
      await hide(ctx, f, candidate);
      const after = await f.read();
      equal(cardIds(after), [], "The withheld card is absent");
      equal(signed(after), [], "The withheld card gets no ref");
      equal(after.assembly.omissions, undefined, "The withheld card does not support an omission notice");
      await rejects(() => f.fetch(ref), "evidence_unavailable");
    },
  };
}

/** @type {readonly ConformanceCase[]} */
export const CONTEXT_READ_SESSION_CARDS_CASES = [
  secondSource("intact"),
  secondSource("forgotten"),
  secondSource("denied"),
  {
    id: "T-SESSION-CARDS-SOURCE-FREE", title: "excludes a source-free card even if a picker supplies an association", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      const { id: memoryId } = await f.memory("The west dome contains the telescope.");
      const cardId = await f.sourceFreeCard(text);
      equal(cardIds(await f.mixed()), [cardId], "The source-free authored card can rank in an ordinary mixed read");
      equal(cardIds(await f.read()), [], "A source-free card has no eligible session association");
      f.addAssociation(memoryId, cardId);
      const result = await f.read();
      equal(cardIds(result), [], "The evidence rule independently excludes the source-free card");
      equal(signed(result), [], "No source-free ref can be issued");
      equal(result.assembly.omissions, undefined, "No source-free omission can be disclosed");
    },
  },
  {
    id: "T-SESSION-CARDS-FORGOTTEN-DELIVERY", title: "rechecks the same forgotten Raw root at all four linked-card boundaries", needs,
    async run(ctx) {
      const { f, candidate, forget } = await lineageFixture(ctx, false);
      const { id } = candidate.record;
      const before = await f.read();
      const [ref] = signed(before);
      check(ref && before.snapshot, "Expected both tokens before the forget");
      equal(cardIds(before), [id], "The zero-Memory card fits in the delivered pack");
      check(JSON.stringify(before.assembly).includes(privateExcerpt), "The intact read delivers card text");
      equal((await f.fetch(ref)).page.text, text, "The intact page redeems");
      check((await f.fetchSnapshot(before.snapshot)).items.some(item => item.type === "card" && item.ref.id === id),
        "The intact snapshot redeems with the card");
      const generations = await f.generations();
      f.forgetWhenPacked(privateExcerpt, forget);
      const error = await caught(() => f.read());
      check(!f.forgetPending(), "Forgot the root after the signed card was packed and before the delivery transaction");
      equal(await f.generations(), generations, "The root changed outside the read set's generation checks");
      check(isCoreErrorShape(error) && error.code === "snapshot_stale", "Delivery rejects the stale selected card");
      check(!JSON.stringify({ ...error, message: error.message }).includes(privateExcerpt), "The error contains no card text");
      const after = await f.read();
      equal(after.assembly.items, before.assembly.items.slice(0, 1), "Assembly after the forget delivers only the original Memory");
      equal(cardIds(after), [], "Assembly after the forget has no card diagnostics");
      equal(after.assembly.omissions, undefined, "Assembly after the forget has no card omission");
      await rejects(() => f.fetchSnapshot(before.snapshot ?? ""), "snapshot_stale");
      await rejects(() => f.fetch(ref), "evidence_unavailable");
    },
  },
  {
    id: "T-SESSION-CARDS-NO-LINK", title: "finds a card without a memory link and redeems both forms of evidence", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      await f.memory("The west dome contains the telescope.");
      const { record } = await f.card(text);
      const ordinary = await f.read("on");
      equal(cardIds(ordinary), [], "The existing picker sees no link");
      const session = await f.read();
      equal(cardIds(session), [record.id], "The session picker sees the Raw source");
      equal(session.assembly.items.slice(0, 1), ordinary.assembly.items, "The compact Memory is unchanged");
      const [ref] = signed(session);
      check(ref && session.snapshot, "Expected a signed ref and linked snapshot");
      equal((await f.fetch(ref)).page.text, text, "The whole card is available");
      const fetched = await f.fetchSnapshot(session.snapshot);
      equal(fetched.items.filter(item => item.type === "card").map(item => item.ref.id), [record.id], "The linked snapshot redeems");
      await rejects(() => f.fetchOn(ref), "evidence_unavailable");
      const ordinarySnapshot = session.snapshot;
      await rejects(() => f.fetchOnSnapshot(ordinarySnapshot), "snapshot_stale");
    },
  },
  {
    id: "T-SESSION-CARDS-ORDER", title: "takes from the mixed ranking and places after the last rendered matching Memory", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      const earlier = await f.memory("The west dome has a telescope.", f.session, 60_000);
      const later = await f.memory("West dome logbook. The west dome records each visit to the west dome.", f.session, 180_000);
      await f.memory("The west dome is behind the library.", { client, sessionId: crypto.randomUUID() }, 120_000);
      await f.card("West dome\nThe west dome opens at dusk.");
      await f.card("West dome\nVisitors reach the observatory on foot.");
      await f.card("West dome\nThe cupola's inside ladder has a missing step.");
      const rank = cardIds(await f.mixed());
      equal(rank.length, 3, "The ordinary 24-item mix ranks all three cards");
      const control = await f.read("on");
      const result = await f.read();
      equal(cardIds(result), rank.slice(0, 2), "The session picker takes the first two cards of the same ranking");
      equal(result.diagnostics.items.filter(({ ref }) => ref.type === "memory"), control.diagnostics.items, "Memory order and diagnostics are unchanged");
      const items = result.diagnostics.items;
      check(items.length === 5 && items[0].ref.id === earlier.id && items[2].ref.id === later.id &&
        items.slice(3).every(item => "linkedFrom" in item && item.linkedFrom.id === later.id),
      "Both cards follow the last matching Memory in rendered order");
      equal(result.assembly.omissions, notice, "The third qualified card is an omission");
    },
  },
  {
    id: "T-SESSION-CARDS-OTHER-SESSION", title: "ignores higher-ranked cards outside the physical receipt session", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      await f.memory("A telescope faces the west dome.");
      const { record: included } = await f.card("West dome\nMaintenance records mention a ladder.");
      const secondary = await f.archive("West dome", f.session, f.scope, 180_000);
      const { record: excluded } = await f.card("West dome\nWest dome west dome west dome.", {
        address: { ...f.session, sessionId: crypto.randomUUID() },
        sentences: [{ source: secondary.source, start: 0, end: 9 }],
      });
      equal(cardIds(await f.mixed())[0], excluded.id, "The excluded card ranks first");
      const result = await f.read();
      equal(cardIds(result), [included.id], "Only the matching session contributes a card");
      equal(result.assembly.omissions, undefined, "An unmatched card does not count as an omission");
    },
  },
  {
    id: "T-SESSION-CARDS-EMBED-MEMO", title: "uses the same query embedding for the compact Memory and mixed rankings",
    needs: [...needs, "semanticRetrieval"],
    async run(ctx) {
      const f = await fixture(ctx, { semantic: true });
      await f.memory("The west dome contains the telescope.");
      const { record } = await f.card(text);
      const result = await f.read();
      equal(cardIds(result), [record.id], "The mixed ranking yields the card");
      equal(f.mixedFinds(), 1, "The read ran the additional mixed find");
      equal(f.embedCalls(), 1, "The two finds share a query embedding");
      equal(result.diagnostics.candidates.channels.semantic.state, "ready", "The Memory ranking used the embedding");
    },
  },
  {
    id: "T-SESSION-CARDS-RANKED-REVISION", title: "delivers only the card revision that the mixed ranking scored", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      await f.memory("The west dome contains the telescope.");
      const { record } = await f.card(text);
      const [ranked] = (await f.mixed()).diagnostics.items.filter(({ ref }) => ref.type === "card");
      check(ranked?.ref.type === "card" && ranked.ref.id === record.id, "The mixed ranking scores the card");
      const body = "West dome\nThe west dome roof was repainted.";
      f.replaceAfterRanking({ ...record, title: "West dome roof", body, contentHash: (await ctx.hash(body)).slice(7) });
      const edited = await f.read();
      check(!f.replacePending(), "The edit landed between the ranking and hydration");
      equal(cardIds(edited), [], "A revision the ranking never scored is not delivered");
      equal(signed(edited), [], "It gets no ref");
      equal(edited.assembly.omissions, undefined, "It is not counted as an omission");
      const next = await f.read();
      const [current] = next.diagnostics.items.filter(({ ref }) => ref.type === "card");
      check(current?.ref.type === "card" && current.ref.id === record.id && ranked.ref.type === "card" &&
        current.ref.bodyRevision !== ranked.ref.bodyRevision, "The next read ranks and delivers the new revision");
      const [ref] = signed(next);
      equal((await f.fetch(ref)).page.text, body, "Its ref redeems the new text");
    },
  },
  {
    id: "T-SESSION-CARDS-RANKING-UNAVAILABLE", title: "an unavailable mixed ranking leaves the Memory-only read", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      await f.memory("The west dome contains the telescope.");
      await f.card(text);
      // The first read maintains the lexical index; compare reads that find nothing left to maintain.
      await f.read("on");
      const control = await f.read("on");
      equal(cardIds(control), [], "The existing picker delivers no card");
      for (const code of /** @type {const} */ (["index_unavailable", "evidence_unavailable"])) {
        f.failNextRanking(code);
        const result = await f.read();
        check(!f.failurePending(), `${code}: the mixed ranking ran and failed`);
        for (const part of /** @type {const} */ (["assembly", "snapshot"])) {
          equal(result[part], control[part], `${code}: the ${part} equals the Memory-only read`);
        }
        const { candidates } = control.diagnostics;
        equal(result.diagnostics, {
          ...control.diagnostics,
          candidates: {
            ...candidates,
            coverage: { ...candidates.coverage, status: "partial" },
            channels: { ...candidates.channels, lexical: {
              ...candidates.channels.lexical, causes: [...candidates.channels.lexical.causes, "unavailable"],
            } },
          },
        }, `${code}: only the ranking diagnostics change`);
      }
    },
  },
  {
    id: "T-SESSION-CARDS-BUDGET", title: "skips an over-budget candidate and continues in ranked order", needs,
    async run(ctx) {
      const f = await fixture(ctx, {
        count: block => fixtureCount(block) + (block.includes("Oversize marker") ? 3001 : 0),
      });
      await f.memory("The west dome contains the telescope.");
      const highest = await f.card("West dome\nWest dome west dome west dome.", { title: "Oversize marker west dome" });
      const next = await f.card("West dome\nA ladder leads to the roof.");
      const ordinary = await f.mixed();
      equal(cardIds(ordinary), [highest.record.id, next.record.id], "The costly card ranks first");
      const result = await f.read();
      equal(cardIds(result), [next.record.id], "The next card fits after the skip");
      equal(result.assembly.omissions, notice, "The qualified costly card counts as omitted");
    },
  },
  privacy("T-SESSION-CARDS-FORGOTTEN-RAW", "a forgotten Raw turn invalidates the card and its ref",
    async (_ctx, f, { source }) => {
      const removed = await f.write(f.scope, tx => f.raw.deleteConversation(tx, f.scope, source));
      check(removed.rawDeleted > 0, "Removed the archived source");
    }),
  privacy("T-SESSION-CARDS-DIRECT-DENIAL", "a direct Raw source denial invalidates the card and its ref",
    async (_ctx, f, { message }) => f.forgetText(f.scope, message.content)),
  privacy("T-SESSION-CARDS-ALIAS-DENIAL", "a logical client denial invalidates the card's physical Raw root and ref",
    async (_ctx, f, { source, message }) => f.denySource(f.scope, { ...source, client: "logical" }, message),
    { client: "mcp", sessionId: "mcp-save:" + crypto.randomUUID() }),
  {
    id: "T-SESSION-CARDS-LINEAGE", title: "forgetting an exact lineage root invalidates the descendant card and ref", needs,
    async run(ctx) {
      const root = ctx.scope(null), project = ctx.scope("project\0" + crypto.randomUUID());
      const f = await fixture(ctx, { scope: project });
      await f.memory("The west dome contains the telescope.");
      const original = await f.archive(text, { client, sessionId: crypto.randomUUID() }, root, 180_000);
      await f.write(root, tx => f.raw.recordLineage(tx, original.key, [original.message]));
      await f.card(text, { messageId: original.message.id });
      const ref = await firstRef(f);
      equal((await f.fetch(ref)).page.text, text, "The descendant initially qualifies");
      await f.write(root, tx => f.raw.deleteConversation(tx, root, original.source));
      const after = await f.read();
      equal(cardIds(after), [], "The descendant is withheld");
      equal(signed(after), [], "The descendant gets no ref");
      await rejects(() => f.fetch(ref), "evidence_unavailable");
    },
  },
  {
    id: "T-SESSION-CARDS-UNRELATED-DENIAL", title: "an unrelated denial preserves the card and ref", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      await f.memory("The west dome contains the telescope.");
      const { record, source, message } = await f.card(text);
      const ref = await firstRef(f);
      const id = crypto.randomUUID();
      await f.denySource(f.scope, { ...source, messageId: id }, { ...message, id });
      equal(cardIds(await f.read()), [record.id], "The card remains attached");
      equal((await f.fetch(ref)).page.text, text, "The original ref still redeems");
    },
  },
  {
    id: "T-SESSION-CARDS-DELIVERY-PURGE", title: "a purge after hydration removes a card-only omission notice", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      await f.memory("The west dome contains the telescope.");
      const { record } = await f.card(text, { title: "West dome " + '"'.repeat(40_000) });
      equal((await f.read()).assembly.omissions, notice, "The oversized card qualifies but cannot be delivered");
      f.purgeOnNextRead(record.id);
      const result = await f.read();
      check(!f.purgePending(), "The purge ran after hydration");
      equal(cardIds(result), [], "The purged card is absent");
      equal(result.assembly.omissions, undefined, "No remaining card supports the notice");
    },
  },
  {
    id: "T-SESSION-CARDS-RANKING-STOP", title: "a deadline during the secondary find leaves the Memory pack intact", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      await f.memory("The west dome contains the telescope.");
      await f.card(text);
      const control = await f.read("on");
      equal(f.mixedFinds(), 0, "The existing mode does not rank cards");
      f.stopRanking();
      const result = await f.read();
      equal(f.mixedFinds(), 1, "The stop happened inside the secondary find");
      equal(result.assembly, control.assembly, "The Memory pack survives untouched");
      equal(result.diagnostics.stops.deadline, true, "Diagnostics show the stop");
      equal(result.diagnostics.candidates.coverage.status, control.diagnostics.candidates.coverage.status, "Coverage keeps its original status");
      equal(result.diagnostics.candidates.channels.lexical.causes, control.diagnostics.candidates.channels.lexical.causes,
        "The deadline adds no lexical cause");
    },
  },
  {
    id: "T-SESSION-CARDS-RANKING-ABORT", title: "an abort during the secondary find leaves the Memory pack intact", needs,
    async run(ctx) {
      const f = await fixture(ctx);
      await f.memory("The west dome contains the telescope.");
      await f.card(text);
      const control = await f.read("on");
      const controller = new AbortController();
      f.stopRanking(() => controller.abort());
      const result = await f.read("session", { signal: controller.signal });
      equal(f.mixedFinds(), 1, "The abort happened inside the secondary find");
      equal(result.assembly, control.assembly, "The Memory pack survives untouched");
    },
  },
  {
    id: "T-SESSION-CARDS-NO-PORT", title: "preserves the Memory pack when the adapter lacks session lookup", needs,
    async run(ctx) {
      const f = await fixture(ctx, { withoutSessionPort: true });
      const { id, revision } = await f.memory("The west dome contains the telescope.");
      const { record } = await f.card(text);
      await f.link(record.id, [{ id, revision }]);
      const control = await f.read("on");
      equal(cardIds(control), [record.id], "The existing picker still follows direct links");
      const result = await f.read();
      equal(result.assembly.items, control.assembly.items.slice(0, 1), "The mode without the optional port delivers only the Memory");
      equal(result.diagnostics.items, control.diagnostics.items.slice(0, 1), "The Memory diagnostics are unchanged");
      equal(f.mixedFinds(), 0, "The unsupported picker leaves the index alone");
    },
  },
  {
    id: "T-SESSION-CARDS-PHYSICAL-SCOPE", title: "matches owner, namespace and client as well as the session string", needs,
    async run(ctx) {
      const scope = ctx.scope(null), namespace = ctx.scope("project\0" + crypto.randomUUID());
      const other = { ...scope, owner: ctx.otherOwner };
      const f = await fixture(ctx, { scope, namespaces: [scope.namespace, namespace.namespace],
        client: "mcp", sessionId: "mcp-save:" + crypto.randomUUID() });
      await f.memory("The west dome contains the telescope.");
      const { record } = await f.card(text);
      const across = await f.card("West dome\nThe tools are stacked.", { target: namespace });
      await f.card("West dome\nThe glass needs cleaning.", { target: other });
      const differentClient = await f.card("West dome\nThe windows are stuck.", { address: { ...f.session, client: "logical" } });
      const mixed = cardIds(await f.mixed());
      check(mixed.includes(across.record.id) && mixed.includes(differentClient.record.id), "Both in-scope competitors appear in the ranking");
      equal(cardIds(await f.read()), [record.id], "Only the exact receipt session can qualify");
    },
  },
];
