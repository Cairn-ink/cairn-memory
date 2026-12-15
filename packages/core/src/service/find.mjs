import { isWellFormedText, validateDenseArray, validateObject } from "../capture/validate.mjs";
import { FUSION_PRESETS } from "../decisions.mjs";
import { CoreError } from "../errors.mjs";
import { prepareCoreText } from "../privacy/text.mjs";
import { canonicalKey } from "../retrieval/bm25.mjs";
import { fuseHostedWithCards } from "../retrieval/fusion.mjs";
import { decodeCursor, RAW_FIND_DEPTH } from "../retrieval/hosted-paging.mjs";
import { documentCardFindItem, documentCardVisible, visibleDocumentCardRows } from "../routing/index.mjs";
import { entry, entryError, scopeOf } from "./entry.mjs";
import { embedRecallQuery, prepareRecallSearch } from "./recall.mjs";
import { readSet } from "./reads.mjs";
import { readRawAppliedRows } from "./raw-correction-reads.mjs";
import { isReadMac, signedReadToken } from "./signed-read-token.mjs";

/** @typedef {import("../ports/host.d.ts").MemoryService} MemoryService */
/** @typedef {import("../ports/retrieval.d.ts").RetrievalScope} RetrievalScope */
/** @typedef {import("../ports/host.d.ts").Layer} Layer */
/** @typedef {import("../ports/common.d.ts").MemoryRow} MemoryRow */
/** @typedef {import("../ports/retrieval.d.ts").RawSegment} RawSegment */
/** @typedef {import("./index.d.mts").MemoryServiceDeps["storage"]} StorageAdapter */
/** @typedef {import("./index.d.mts").FindTimingRecord} FindTimingRecord */
/** @typedef {import("../ports/common.d.ts").Scope} Scope */
/** @typedef {import("../ports/common.d.ts").ItemRef} ItemRef */
/** @typedef {import("../ports/unit-of-work.d.ts").Tx} Tx */
/** @typedef {import("../routing/index.mjs").DocumentCardFindItem} DocumentCardFindItem */
/** @typedef {NonNullable<StorageAdapter["documentCards"]>} CardStore */
/** @typedef {NonNullable<CardStore["visibilityInputs"]>} CardVisibilityLoader */
/** @typedef {NonNullable<Awaited<ReturnType<CardVisibilityLoader>>[number]>} CardVisibilityInput */
/** @typedef {"memory" | "card" | "raw"} Kind */
/** @typedef {{ position: string | number, state: string | null, model: string | null }} FindPosition */
/** @typedef {Awaited<ReturnType<NonNullable<import("./index.d.mts").MemoryServiceDeps["embedQuery"]>["embedQuery"]>>} Embedding */
/** @template T @typedef {{ layer: Layer, deliver?: (tx: Tx) => Promise<T[]> }} RankedLayer */
/** @typedef {<T>(body: (tx: Tx) => Promise<T>) => Promise<T>} ReadRun */
/** @typedef {ReturnType<typeof findTokens>} FindTokens */
/** @template T @typedef {(run: ReadRun, tokens: FindTokens | undefined, reportRank: (report: () => void) => void) => Promise<RankedLayer<T>>} RankLayer */
/** @template T @typedef {{ layer: Layer } | { rank: RankLayer<T> }} PreparedLayer */

const kindsForFind = /** @type {const} */ (["memory", "card", "raw"]);
const FIND_CURSOR_LIMIT = 8192;

/** @param {unknown} value */
function timeBound(value) {
  if (value === undefined) return value;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CoreError("invalid_input");
  }
  return value;
}

/** @param {unknown} value */
function findOptions(value) {
  const { limit = 8, kinds = ["memory", "card"], clients, sinceMs, untilMs, cursors } =
    validateObject(value, ["limit", "kinds", "clients", "sinceMs", "untilMs", "cursors"]);
  if (Object.getPrototypeOf(value) !== Object.prototype ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new CoreError("invalid_input");
  }

  const requested = validateDenseArray(kinds, 1, 3);
  if (!requested.every(kind => kind === "memory" || kind === "card" || kind === "raw") ||
      new Set(requested).size !== requested.length) throw new CoreError("invalid_input");

  /** @type {Pick<RetrievalScope, "clients" | "window">} */
  const filters = {};
  if (clients !== undefined) {
    const list = validateDenseArray(clients, 1, Number.MAX_SAFE_INTEGER);
    if (!list.every(isWellFormedText) || list.includes("")) throw new CoreError("invalid_input");
    filters.clients = [...new Set(list)];
  }

  const since = timeBound(sinceMs);
  const until = timeBound(untilMs);
  if (since !== undefined && until !== undefined && since >= until) throw new CoreError("invalid_input");
  if (since !== undefined || until !== undefined) {
    filters.window = { sinceMs: since, untilMs: until };
  }
  return { limit, requested, filters, cursors: findCursors(cursors) };
}

/** @param {unknown} value */
function findCursors(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).some(key => !kindsForFind.some(kind => kind === key))) {
    throw new CoreError("invalid_cursor");
  }
  return /** @type {Partial<Record<Kind, unknown>>} */ (value);
}

/** @param {import("../ports/host.d.ts").ReadTokenIdentity} identity */
function findTokens({ storeId, cursorKey }) {
  const signer = signedReadToken(cursorKey);
  /** @param {unknown[]} request */
  const bind = request => (/** @type {string} */ body) => JSON.stringify(["find-cursor-v1", storeId, request, body]);

  return {
    /** @param {string} value */
    mac: value => signer.mac(JSON.stringify(["find-state-v1", storeId, value])),
    /** @param {unknown} cursor @param {unknown[]} request @param {Kind} kind @returns {Promise<FindPosition | null>} */
    async read(cursor, request, kind) {
      if (cursor === undefined) return null;
      if (typeof cursor !== "string" || cursor.length > FIND_CURSOR_LIMIT) throw new CoreError("invalid_cursor");
      const payload = await signer.decode(cursor, bind(request));
      if (!Array.isArray(payload) || payload.length !== 3) throw new CoreError("invalid_cursor");
      const [position, state, model] = payload;
      const depth = kind === "raw" ? RAW_FIND_DEPTH : 2 * FUSION_PRESETS.hosted.pool;
      if ((model !== null && !isReadMac(model)) ||
          (kind === "memory"
            ? typeof position !== "string" || !position || state !== null
            : !Number.isSafeInteger(position) || position <= 0 || position >= depth || !isReadMac(state))) {
        throw new CoreError("invalid_cursor");
      }
      return { position, state, model };
    },

    /** @param {FindPosition} page @param {unknown[]} request */
    async write({ position, state, model }, request) {
      const token = await signer.encode([position, state, model], bind(request));
      if (token.length > FIND_CURSOR_LIMIT) throw new CoreError("context_item_too_large");
      return token;
    },
  };
}

/** @param {boolean} [requested] @returns {Layer} */
function notSearched(requested) {
  return requested
    ? { status: "not_searched", count: 0, code: "capability_unavailable" }
    : { status: "not_searched", count: 0 };
}

/** @param {unknown} error @param {boolean} paging @returns {Layer} */
function unavailable(error, paging) {
  return { status: "unavailable", count: 0, code: entryError(error).code, ...(paging && { nextCursor: null }) };
}

/** @template T
 * @param {RankedLayer<T>} ranked @param {boolean} paging @param {Tx} [tx]
 * @returns {Promise<{items: T[], layer: Layer}>}
 */
async function deliverLayer({ layer, deliver }, paging, tx) {
  if (!deliver) return { items: [], layer };
  try {
    if (!tx) throw new CoreError("internal_error");
    const items = await deliver(tx);
    return { items, layer: { ...layer, count: items.length } };
  } catch (error) {
    return { items: [], layer: unavailable(error, paging) };
  }
}

/** @param {CardStore | undefined} store */
function cardVisibilityLoader(store) {
  return typeof store?.visibilityInputs === "function" ? store.visibilityInputs.bind(store) : undefined;
}

/** @param {CardVisibilityInput} input @param {Pick<CardVisibilityInput["card"], "title" | "body">} [card] */
function cardVersion({ version, card: ranked }, { title, body } = ranked) {
  return [version?.revision, version?.bodyRevision, title ?? null, body];
}

/** @param {Omit<RawSegment, "score">} segment @param {string} [witness] */
function rawVersion({ client, sessionId, messageId, role, occurredAtMs, content }, witness) {
  return [client, sessionId, messageId, role, occurredAtMs, witness === undefined ? content : undefined, witness];
}

/**
 * @param {CardStore} store @param {CardVisibilityLoader} load
 * @param {Tx} tx @param {Scope} scope @param {ItemRef} ref
 */
async function readVisibleCard(store, load, tx, scope, ref) {
  if (ref.type !== "card" || ref.namespace !== scope.namespace) return null;
  const card = await store.get(tx, scope, ref.id);
  if (!card || card.id !== ref.id) return null;
  const [input] = await load(tx, scope, [ref]);
  if (!input || input.card.id !== ref.id || input.card.scope.owner !== scope.owner ||
      input.card.scope.namespace !== scope.namespace) return null;
  const checkedCard = { ...card, title: card.title ?? null };
  const verdict = await documentCardVisible({
    ...input, requestedScope: scope, card: { ...checkedCard, canonicalSessionKey: input.card.canonicalSessionKey },
  });
  return verdict.visible ? { card: checkedCard, memoryStates: input.memoryStates, version: cardVersion(input, checkedCard) } : null;
}

/** @param {import("./index.d.mts").MemoryServiceDeps["clock"]} clock */
function trackFind(clock) {
  /** @type {FindTimingRecord} */
  const record = {
    version: 1, totalMs: 0, gateMs: 0, embedMs: null,
    memory: { status: "skipped", ms: 0, tx: 0 },
    raw: { status: "skipped", ms: 0, tx: 0 },
    card: { status: "skipped", ms: 0, tx: 0 },
    delivery: { ms: 0, tx: 0 },
    paging: false,
  };
  function now() {
    try {
      const ms = clock.monotonicMs();
      return Number.isFinite(ms) ? ms : NaN;
    } catch {
      return NaN;
    }
  }
  /** @param {number} start */
  function elapsed(start) {
    const ms = now() - start;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  const start = now();
  /** @param {"gateMs" | "embedMs"} field */
  function measure(field) {
    const start = now();
    return () => {
      record[field] = (record[field] ?? 0) + elapsed(start);
    };
  }
  return {
    record, measure,
    /** @param {Kind | "delivery"} phase */
    measurePhase(phase) {
      const start = now();
      return (excludeMs = 0) => {
        const ms = Math.max(0, elapsed(start) - excludeMs);
        record[phase].ms += ms;
        return ms;
      };
    },
    finish() {
      record.totalMs = elapsed(start);
    },
  };
}

/** @param {(record: FindTimingRecord) => void} observe @param {FindTimingRecord} record */
function scheduleFindTiming(observe, record) {
  setTimeout(async () => {
    try {
      await observe(record);
    } catch {
      // Observer failures are isolated from the request.
    }
  }, 0);
}

/** @param {import("./index.d.mts").MemoryServiceDeps} deps @returns {MemoryService["find"]} */
export function findMethod(deps) {
  const { storage, findTiming, gate, embedQuery } = deps;
  const { uow: baseUow, fence, raw, capabilities, documentCards, documentCardCandidates, snapshot, contextRead, inspect } = storage;
  const memoryDeps = snapshot.findMemory
    ? { ...deps, storage: { ...storage, snapshot: snapshot.findMemory } }
    : deps;
  const searchMemories = prepareRecallSearch(deps);
  const pageMemories = prepareRecallSearch(memoryDeps, true);
  /** @type {(timing: ReturnType<typeof trackFind> | undefined, ...args: Parameters<MemoryService["find"]>) => ReturnType<MemoryService["find"]>} */
  const runFind = async (timing, input, rawQuery, options) => {
    const scope = scopeOf(input);
    if (rawQuery !== null && typeof rawQuery !== "string") throw new CoreError("invalid_input");
    const { limit, requested, filters, cursors } = findOptions(options);
    const paging = cursors !== undefined;
    if (timing) timing.record.paging = paging;
    const firstPage = !paging || Object.keys(cursors).length === 0;
    const query = prepareCoreText(rawQuery ?? "");
    const readScope = readSet(scope, filters);
    const clients = filters.clients?.slice().sort() ?? null;
    /** @param {Kind} kind */
    const selected = kind => firstPage ? requested.includes(kind) : cursors?.[kind] !== undefined;
    /** @param {Kind} kind */
    const binding = kind => [scope.owner, scope.namespace, query, kind, clients,
      filters.window?.sinceMs ?? null, filters.window?.untilMs ?? null, limit,
      kind === "card" ? ["card-scope-v1", null] : null];

    const identity = contextRead ?? inspect;
    /** @type {ReadRun} */
    const read = body => baseUow.run(scope.owner, { readOnly: true }, body);
    /** @template T @param {Kind | "delivery"} phase @param {(tx: Tx) => Promise<T>} body */
    function countedRead(phase, body) {
      if (timing) timing.record[phase].tx++;
      return read(body);
    }
    /** @template T @param {(tx: Tx) => Promise<T>} body @param {() => number} [rankMs] */
    async function timedDeliveryRead(body, rankMs) {
      const finish = timing?.measurePhase("delivery");
      try {
        return await countedRead("delivery", body);
      } finally {
        finish?.(rankMs?.());
      }
    }
    const deliveryRead = timing ? timedDeliveryRead : read;
    /** @param {Tx} tx */
    async function readTokens(tx) {
      if (typeof identity?.identity !== "function") throw new CoreError("capability_unavailable");
      return findTokens(await identity.identity(tx));
    }

    /** @type {Promise<FindTokens> | undefined} */
    let previewTokens;
    let previewLoaded = false;
    const previewIdentity = identity?.identityForFind?.bind(identity);
    /** @type {Set<Kind>} */
    const tokenLayers = new Set();
    /** @param {Kind} kind */
    async function preparePosition(kind) {
      if (!paging) return { page: null, tokens: undefined };
      if (typeof identity?.identity !== "function") throw new CoreError("capability_unavailable");
      tokenLayers.add(kind);
      if (firstPage) return { page: null, tokens: undefined };
      // Authenticate before deciding whether a continuation needs a gate or embed.
      // Older identity providers can still authenticate in their own read transaction.
      const tokens = await (previewTokens ??= previewIdentity
        ? previewIdentity().then(findTokens)
        : countedRead(kind, readTokens));
      previewLoaded = true;
      const page = await tokens.read(cursors?.[kind], binding(kind), kind);
      return { page, tokens };
    }
    const rawRequested = selected("raw");
    const rawAvailable = capabilities.rawArchive && raw;
    const searchRaw = rawRequested && query && rawAvailable;
    const cardRequested = selected("card");
    const loadCardVisibility = cardVisibilityLoader(documentCards);
    const cardAvailable = capabilities.documentCardSearch && documentCardCandidates && loadCardVisibility;
    const searchCards = cardRequested && query && cardAvailable;

    /** @type {Promise<Embedding> | undefined} */
    let sharedEmbedding;
    /** @type {Embedding | undefined} */
    let firstEmbedding;
    /** @param {FindPosition} page @param {ReturnType<typeof findTokens> | undefined} tokens */
    async function rankingEmbedding(page, tokens) {
      if (page.model === null) return undefined;
      try {
        if (embedQuery) {
          /** @type {(() => void) | undefined} */
          let finishEmbed;
          sharedEmbedding ??= (async () => {
            const finishGate = timing?.measure("gateMs");
            try {
              await gate.assertOpen(scope.owner, "dispatch");
            } finally {
              finishGate?.();
            }
            finishEmbed = timing?.measure("embedMs");
            return embedRecallQuery(embedQuery, scope.owner, query);
          })();
          let embedding;
          try {
            embedding = await sharedEmbedding;
          } finally {
            finishEmbed?.();
          }
          if (await tokens?.mac(embedding.model) === page.model) return embedding;
        }
      } catch {
        // A continuation needs the ranking path from its first page.
      }
      throw new CoreError("cursor_stale");
    }

    /** @returns {Promise<PreparedLayer<MemoryRow>>} */
    async function prepareMemory() {
      if (!selected("memory")) return { layer: notSearched() };
      let wrongModel = false;
      try {
        const { page, tokens: preview } = await preparePosition("memory");
        if (page?.model && (!embedQuery || !capabilities.semanticRetrieval || !storage.vector)) {
          throw new CoreError("invalid_cursor");
        }
        // Capture the embedding as recall computes it and check a hybrid
        // continuation's model before sending the vector to the memory index.
        const recallDeps = paging ? memoryDeps : deps;
        let search = paging ? pageMemories : searchMemories;
        const shareEmbedding = embedQuery && (paging ? query : searchRaw || searchCards);
        if (shareEmbedding) search = prepareRecallSearch({
          ...recallDeps,
          embedQuery: {
            async embedQuery(owner, text, options) {
              const finishEmbed = sharedEmbedding ? undefined : timing?.measure("embedMs");
              let embedding;
              try {
                sharedEmbedding ??= embedQuery.embedQuery(owner, text, options);
                embedding = await sharedEmbedding;
              } finally {
                finishEmbed?.();
              }
              firstEmbedding = embedding;
              if (page?.model && page.model !== await preview?.mac(embedding.model)) {
                wrongModel = true;
                throw new CoreError("invalid_cursor");
              }
              return embedding;
            },
          },
        }, paging, true);
        const rank = await search(scope, query, { cursor: page?.position ?? null, limit, mode: "search" }, filters, timing);
        return { async rank(run, tokens, reportRank) {
          const result = await run(rank);
          if (result.report) reportRank(result.report);
          const inner = result.nextCursor;
          let nextCursor = null;
          if (tokens && inner !== null) {
            // Lexical fallback and recent use no embedding on later pages.
            const position = /** @type {unknown[]} */ (decodeCursor(inner));
            nextCursor = await tokens.write({
              position: inner, state: null, model: query && position.at(-1) === "hybrid" && firstEmbedding
                ? await tokens.mac(firstEmbedding.model) : null,
            }, binding("memory"));
          }
          const deliver = result.deliver;
          return {
            layer: { status: "ok", count: 0, ...(paging && { nextCursor }) },
            ...(deliver && { deliver: async tx => (await deliver(tx)).items }),
          };
        } };
      } catch (error) {
        return { layer: unavailable(wrongModel ? new CoreError("invalid_cursor") : error, paging) };
      }
    }

    /** @returns {Promise<PreparedLayer<RawSegment>>} */
    async function prepareRaw() {
      const layer = notSearched(rawRequested && !rawAvailable);
      if (!searchRaw && cursors?.raw === undefined) return { layer };
      try {
        const { page, tokens: preview } = await preparePosition("raw");
        if (!searchRaw) {
          if (page) throw new CoreError("cursor_stale");
          return { layer };
        }
        const embedding = page ? await rankingEmbedding(page, preview) : firstEmbedding;
        return { async rank(run, tokens) {
          const offset = Number(page?.position ?? 0);
          const { ranked, layer } = await run(async tx => {
            const result = await searchRaw.raw(tx, readScope, query, "search",
              { limit, ...(paging && { offset }), ...(embedding?.vector && { queryVector: embedding.vector }) });
            const state = tokens && result.page
              ? await tokens.mac(JSON.stringify([result.page.state, result.coverage.complete])) : null;
            if (page && state !== page.state) throw new CoreError("cursor_stale");
            const nextCursor = tokens && state && result.page?.hasMore ? await tokens.write({
              position: offset + limit, state, model: embedding?.vector ? await tokens.mac(embedding.model) : null,
            }, binding("raw")) : null;
            /** @type {Layer} */
            const layer = { status: "ok", count: 0, ...(paging && { nextCursor }) };
            if (result.coverage.complete === false) layer.code = "index_unavailable";
            const ranked = result.segments.map(segment => ({
              ref: segment.ref, score: segment.score, version: rawVersion(segment, result.witnesses?.get(segment.ref.id)),
            }));
            return { ranked, layer };
          });
          return {
            layer,
            async deliver(tx) {
              if (!ranked.length) return [];
              const versions = new Map(ranked.map(({ ref, version }) => [canonicalKey(ref), version]));
              /** @type {import("../ports/retrieval.d.ts").RawVersionMatch} */
              const matches = (current, witness) => {
                const version = versions.get(canonicalKey(current.ref));
                return version !== undefined && rawVersion(current, witness).every((value, i) => value === version[i]);
              };
              const rows = storage.rawCorrections
                ? (await readRawAppliedRows(storage, tx, readScope, ranked.map(({ ref }) => ref.id))).flatMap(({ original, text, witness }) => {
                  const current = { ...original, content: text };
                  return matches(current, witness) ? [current] : [];
                })
                : await fence.readVisibleRaw?.(tx, readScope, ranked.map(({ ref }) => ref), matches);
              if (!rows) throw new CoreError("capability_unavailable");
              const byRef = new Map(rows.map(row => [canonicalKey(row.ref), row]));
              const items = [];
              for (const { ref, score } of ranked) {
                const row = byRef.get(canonicalKey(ref));
                if (row) items.push({ ...row, score });
              }
              return items;
            },
          };
        } };
      } catch (error) {
        return { layer: unavailable(error, paging) };
      }
    }

    /** @returns {Promise<PreparedLayer<DocumentCardFindItem>>} */
    async function prepareCard() {
      const layer = notSearched(cardRequested && query.length > 0 && !cardAvailable);
      if (!searchCards && cursors?.card === undefined) return { layer };
      try {
        const { page, tokens: preview } = await preparePosition("card");
        if (!searchCards || !documentCards || !documentCardCandidates || !loadCardVisibility) {
          if (page) throw new CoreError("cursor_stale");
          return { layer };
        }
        const pool = FUSION_PRESETS.hosted.pool;
        const embedding = page ? await rankingEmbedding(page, preview) : firstEmbedding;
        return { async rank(run, tokens) {
          const offset = Number(page?.position ?? 0);
          const { pageCards, nextCursor } = await run(async tx => {
            const words = await documentCardCandidates.lexical(tx, readScope, query, pool, {});
            const semantic = embedding?.vector && embedding.model
              ? await documentCardCandidates.vector(tx, readScope, embedding.vector, embedding.model, pool)
              : null;
            const vectorRows = semantic?.coverage.complete === true ? semantic.rows : null;
            const refs = [...words.rows, ...(semantic?.rows ?? [])].map(({ ref }) => ref);
            const inputs = await loadCardVisibility(tx, scope, refs);
            const byRef = new Map(refs.map((ref, i) => [ref, inputs[i]]));
            /** @param {ItemRef} ref */
            const load = ref => {
              const input = byRef.get(ref);
              return input && ref.namespace === scope.namespace ? { ...input, requestedScope: scope } : null;
            };
            const { rows: cardLexical } = await visibleDocumentCardRows(words.rows, load);
            const cardVector = vectorRows && (await visibleDocumentCardRows(vectorRows, load, tx.readOnly)).rows;
            const { rows } = fuseHostedWithCards(
              { memoryLexical: [], memoryVector: [], cardLexical, cardVector },
              { offset: 0, limit: paging ? 2 * pool : limit, floor: false },
            );
            const hasMore = offset + limit < rows.length;
            let state = null;
            if (tokens && (page || hasMore)) {
              const generation = await documentCardCandidates.stateToken?.(tx, readScope);
              state = await tokens.mac(JSON.stringify([generation, semantic?.coverage.complete === true, rows.map(row => {
                const card = byRef.get(row.ref)?.card;
                return [row.ref, String(row.updatedAtUs), row.score, card?.title, card?.body];
              })]));
              if (page && page.state !== state) throw new CoreError("cursor_stale");
            }
            const nextCursor = tokens && hasMore ? await tokens.write({
              position: offset + limit, state, model: semantic && embedding ? await tokens.mac(embedding.model) : null,
            }, binding("card")) : null;
            const pageCards = [];
            for (const { ref } of rows.slice(offset, offset + limit)) {
              const input = byRef.get(ref);
              if (!input) continue;
              const record = input.card.body === undefined || input.card.title === undefined
                ? await documentCards.get(tx, scope, ref.id) : input.card;
              if (record) pageCards.push({ ref, version: cardVersion(input, record) });
            }
            return { pageCards, nextCursor };
          });
          return {
            layer: { status: "ok", count: 0, ...(paging && { nextCursor }) },
            ...(pageCards.length && { async deliver(tx) {
              const items = [];
              for (const { ref, version } of pageCards) {
                const visible = await readVisibleCard(documentCards, loadCardVisibility, tx, scope, ref);
                if (visible && visible.version.every((value, i) => value === version[i])) {
                  items.push(documentCardFindItem(visible.card, query));
                }
              }
              return items;
            } }),
          };
        } };
      } catch (error) {
        return { layer: unavailable(error, paging) };
      }
    }

    const memoryPlan = await prepareMemory();
    const rawPlan = await prepareRaw();
    const cardPlan = await prepareCard();
    // The base read the signer before any dependent rank, even if preparation later failed.
    const needsTokenLoad = tokenLayers.size > 0 && (firstPage || (!!previewIdentity && previewLoaded));
    const firstRank = "rank" in memoryPlan ? "memory" : "rank" in rawPlan ? "raw" : "rank" in cardPlan ? "card" : undefined;

    let signer = previewLoaded && !previewIdentity ? await previewTokens : undefined;
    /** @type {{memory?: RankedLayer<MemoryRow>, raw?: RankedLayer<RawSegment>, card?: RankedLayer<DocumentCardFindItem>}} */
    const completed = {};
    /** @type {Kind | undefined} */
    let lastRank;
    let sharedRankMs = 0;
    /** @param {ReadRun} run @param {(report: () => void) => void} reportRank
     * @param {{error: unknown, kind: Kind | undefined}} [retry]
     */
    async function rankLayers(run, reportRank, retry) {
      /** @template T @param {Kind} kind @param {PreparedLayer<T>} plan
       * @param {RankedLayer<T>} [prior] @returns {Promise<RankedLayer<T>>}
       */
      async function rankLayer(kind, plan, prior) {
        if (retry?.kind === kind) return { layer: unavailable(retry.error, paging) };
        if (prior) return prior;
        if (!("rank" in plan)) return plan;
        if (signer && !firstPage) {
          try {
            await signer.read(cursors?.[kind], binding(kind), kind);
          } catch (error) {
            return { layer: unavailable(error, paging) };
          }
        }
        if (!retry) lastRank = kind;
        /** @type {ReadRun} */
        const rankRead = retry ? body => countedRead(kind, body) : run;
        const finishRank = timing?.measurePhase(kind);
        try {
          return await plan.rank(rankRead, signer, reportRank);
        } catch (error) {
          if (!retry) throw error;
          return { layer: unavailable(error, paging) };
        } finally {
          const ms = finishRank?.();
          if (!retry && ms !== undefined) sharedRankMs += ms;
        }
      }
      const memory = completed.memory = await rankLayer("memory", memoryPlan, completed.memory);
      const raw = completed.raw = await rankLayer("raw", rawPlan, completed.raw);
      const card = completed.card = await rankLayer("card", cardPlan, completed.card);
      return { memory, raw, card };
    }

    /** @param {Awaited<ReturnType<typeof rankLayers>>} ranked @param {Tx} [tx] */
    async function deliver({ memory, raw, card }, tx) {
      const memories = await deliverLayer(memory, paging, tx);
      const cards = await deliverLayer(card, paging, tx);
      const segments = await deliverLayer(raw, paging, tx);
      return {
        memories: memories.items, cards: cards.items, raw: segments.items,
        layers: { memory: memories.layer, card: cards.layer, raw: segments.layer },
      };
    }
    /** @param {Awaited<ReturnType<typeof rankLayers>>} ranked */
    function hasDelivery({ memory, raw, card }) {
      return memory.deliver !== undefined || raw.deliver !== undefined || card.deliver !== undefined;
    }
    /** @param {Awaited<ReturnType<typeof rankLayers>>} ranked @param {unknown} error */
    function failedDelivery({ memory, raw, card }, error) {
      /** @template T @param {RankedLayer<T>} layer */
      const invalidate = layer => layer.deliver ? { layer: unavailable(error, paging) } : layer;
      return deliver({ memory: invalidate(memory), raw: invalidate(raw), card: invalidate(card) });
    }

    if (!("rank" in memoryPlan || "rank" in rawPlan || "rank" in cardPlan) && !needsTokenLoad) {
      return deliver({ memory: memoryPlan, raw: rawPlan, card: cardPlan });
    }

    /** @type {Awaited<ReturnType<typeof rankLayers>> | undefined} */
    let ranked;
    /** @type {(() => void) | undefined} */
    let report;
    const loadTokens = needsTokenLoad || (paging && firstRank !== undefined);
    let opened = false;
    let loadingTokens = false;
    let delivered = false;
    try {
      const result = await deliveryRead(async tx => {
        opened = true;
        if (loadTokens) {
          loadingTokens = true;
          signer = await readTokens(tx);
          loadingTokens = false;
        }
        /** @type {ReadRun} */
        const inSnapshot = body => body(tx);
        ranked = await rankLayers(inSnapshot, event => { report = event; });
        const result = await deliver(ranked, tx);
        delivered = true;
        return result;
      }, () => sharedRankMs);
      report?.();
      return result;
    } catch (error) {
      if (!delivered && ranked && hasDelivery(ranked)) {
        report?.();
        return failedDelivery(ranked, error);
      }
      if (delivered || loadingTokens || (needsTokenLoad && (!opened || (ranked && !lastRank)))) {
        if (delivered) report?.();
        const invalidateTokens = delivered ? loadTokens : needsTokenLoad;
        /** @template T @param {Kind} kind @param {PreparedLayer<T>} plan */
        const invalidate = (kind, plan) => "rank" in plan || (invalidateTokens && tokenLayers.has(kind))
          ? { layer: unavailable(error, paging) } : plan;
        return deliver({ memory: invalidate("memory", memoryPlan), raw: invalidate("raw", rawPlan), card: invalidate("card", cardPlan) });
      }
      // Preserve completed ranks and resume at the next base-path read. If
      // there was no delivery, a read rejection belongs to the last rank.
      report?.();
      const retried = await rankLayers(read, event => event(), { error, kind: opened ? lastRank : firstRank });
      if (!hasDelivery(retried)) return deliver(retried);
      try {
        return await deliveryRead(tx => deliver(retried, tx));
      } catch (deliveryError) {
        return failedDelivery(retried, deliveryError);
      }
    }
  };
  // A null query leaves both the raw and card arrays empty.
  const find = entry(runFind.bind(null, undefined));
  if (typeof findTiming !== "function") return /** @type {MemoryService["find"]} */ (find);
  /** @type {typeof find} */
  const timedFind = async (...args) => {
    const timing = trackFind(deps.clock);
    try {
      const result = await entry(runFind.bind(null, timing))(...args);
      for (const kind of kindsForFind) {
        const layer = result.layers[kind];
        timing.record[kind].status = layer.status === "ok" ? "searched"
          : layer.status === "unavailable" || layer.code === "capability_unavailable" ? "unavailable" : "skipped";
      }
      return result;
    } finally {
      timing.finish();
      scheduleFindTiming(findTiming, timing.record);
    }
  };
  return /** @type {MemoryService["find"]} */ (timedFind);
}

/** @param {Pick<import("../ports/index.d.ts").StorageAdapter, "uow" | "hydrate" | "fence">} storage
 * @param {{ readReceipts: boolean }} options
 * @returns {MemoryService["read"]} */
export function readMethod({ uow, hydrate, fence }, { readReceipts }) {
  return entry(async (input, target) => {
    const scope = scopeOf(input);
    const { type, id } = validateObject(target, ["type", "id"]);
    if ((type !== "memory" && type !== "card") || typeof id !== "string") throw new CoreError("invalid_input");
    if (type === "card" || !hydrate) throw new CoreError("capability_unavailable");

    const readScope = readSet(scope);
    /** @type {import("../ports/common.d.ts").ItemRef} */
    const ref = { type, id, namespace: scope.namespace };
    /** @param {import("../ports/common.d.ts").ItemRef} candidate */
    const isRequested = candidate => candidate.type === type && candidate.id === id &&
      candidate.namespace === scope.namespace;
    /** @param {import("../ports/retrieval.d.ts").HydratedItem} candidate */
    const matches = ({ ref, memory }) => isRequested(ref) && memory?.id === id &&
      memory.scope.owner === scope.owner && memory.scope.namespace === scope.namespace;

    const initial = await uow.run(scope.owner, { readOnly: true }, tx =>
      hydrate.hydrate(tx, readScope, [ref], "read", { receipts: false }));
    return uow.run(scope.owner, { readOnly: true }, async tx => {
      const hydrated = await hydrate.hydrate(tx, readScope, [ref], "read", readReceipts ? undefined : { receipts: false });
      const visible = await fence.assertVisible(tx, readScope, [ref], "read");
      const result = hydrated.find(matches);
      if (!result?.memory || !visible.some(isRequested) || !initial.some(matches)) return { status: "not_found" };
      return {
        status: "found", item: result.memory,
        receipts: readReceipts ? result.receipts ?? [] : [],
        sourceDates: readReceipts ? result.sourceDates ?? null : null,
      };
    });
  });
}

/** @param {Pick<StorageAdapter, "uow" | "documentCards">} storage
 * @returns {MemoryService["readCard"]} */
export function readCardMethod({ uow, documentCards }) {
  return entry(async (input, id) => {
    const scope = scopeOf(input);
    if (typeof id !== "string") throw new CoreError("invalid_input");
    const load = cardVisibilityLoader(documentCards);
    if (!documentCards || !load) throw new CoreError("capability_unavailable");
    return uow.run(scope.owner, { readOnly: true }, async tx => {
      const visible = await readVisibleCard(documentCards, load, tx, scope, { type: "card", id, namespace: scope.namespace });
      if (!visible) return { status: "not_found" };
      const { card: { title, body, date, origin, sourceMessage, sourceMemories }, memoryStates } = visible;
      const sourceMemoryIds = sourceMemories.filter(({ id }) => {
        const state = memoryStates.get(id)?.status;
        return state === "visible" || state === "historical";
      }).map(({ id }) => id);
      return {
        status: "found",
        card: { id, title, body, date, origin: origin ?? null, sourceClient: sourceMessage?.client ?? null, sourceMemoryIds },
      };
    });
  });
}
