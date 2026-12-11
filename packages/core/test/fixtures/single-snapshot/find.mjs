// Frozen rank-then-deliver reference for byte parity tests.
import { isWellFormedText, validateDenseArray, validateObject } from "../../../src/capture/validate.mjs";
import { FUSION_PRESETS } from "../../../src/decisions.mjs";
import { CoreError } from "../../../src/errors.mjs";
import { prepareCoreText } from "../../../src/privacy/text.mjs";
import { canonicalKey } from "../../../src/retrieval/bm25.mjs";
import { fuseHostedWithCards } from "../../../src/retrieval/fusion.mjs";
import { decodeCursor, RAW_FIND_DEPTH } from "../../../src/retrieval/hosted-paging.mjs";
import { documentCardFindItem, documentCardVisible, visibleDocumentCardRows } from "../../../src/routing/index.mjs";
import { entry, entryError, scopeOf } from "../../../src/service/entry.mjs";
import { embedRecallQuery, prepareRecallSearch } from "./recall.mjs";
import { readSet } from "../../../src/service/reads.mjs";
import { isReadMac, signedReadToken } from "../../../src/service/signed-read-token.mjs";

const kindsForFind = (["memory", "card", "raw"]);
const FIND_CURSOR_LIMIT = 8192;

function timeBound(value) {
  if (value === undefined) return value;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CoreError("invalid_input");
  }
  return value;
}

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

function findCursors(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).some(key => !kindsForFind.some(kind => kind === key))) {
    throw new CoreError("invalid_cursor");
  }
  return (value);
}

function findTokens({ storeId, cursorKey }) {
  const signer = signedReadToken(cursorKey);
  const bind = request => (body) => JSON.stringify(["find-cursor-v1", storeId, request, body]);

  return {
    mac: value => signer.mac(JSON.stringify(["find-state-v1", storeId, value])),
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

    async write({ position, state, model }, request) {
      const token = await signer.encode([position, state, model], bind(request));
      if (token.length > FIND_CURSOR_LIMIT) throw new CoreError("context_item_too_large");
      return token;
    },
  };
}

function notSearched(requested) {
  return requested
    ? { status: "not_searched", count: 0, code: "capability_unavailable" }
    : { status: "not_searched", count: 0 };
}

function unavailable(error, paging) {
  return { status: "unavailable", count: 0, code: entryError(error).code, ...(paging && { nextCursor: null }) };
}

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

function cardVisibilityLoader(store) {
  return typeof store?.visibilityInputs === "function" ? store.visibilityInputs.bind(store) : undefined;
}

function cardVersion({ version, card: ranked }, { title, body } = ranked) {
  return [version?.revision, version?.bodyRevision, title ?? null, body];
}

function rawVersion({ client, sessionId, messageId, role, occurredAtMs, content }, witness) {
  return [client, sessionId, messageId, role, occurredAtMs, content, witness];
}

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

export function findMethod(deps) {
  const { storage, embedQuery, gate } = deps;
  const { uow, fence, raw, capabilities, documentCards, documentCardCandidates, snapshot, contextRead, inspect } = storage;
  const memoryDeps = snapshot.findMemory
    ? { ...deps, storage: { ...storage, snapshot: snapshot.findMemory } }
    : deps;
  const searchMemories = prepareRecallSearch(deps);
  const pageMemories = prepareRecallSearch(memoryDeps, true);
  const find = entry(async (input, rawQuery, options) => {
    const scope = scopeOf(input);
    if (rawQuery !== null && typeof rawQuery !== "string") throw new CoreError("invalid_input");
    const { limit, requested, filters, cursors } = findOptions(options);
    const paging = cursors !== undefined;
    const firstPage = !paging || Object.keys(cursors).length === 0;
    const query = prepareCoreText(rawQuery ?? "");
    const readScope = readSet(scope, filters);
    const clients = filters.clients?.slice().sort() ?? null;
    const selected = kind => firstPage ? requested.includes(kind) : cursors?.[kind] !== undefined;
    const binding = kind => [scope.owner, scope.namespace, query, kind, clients,
      filters.window?.sinceMs ?? null, filters.window?.untilMs ?? null, limit,
      kind === "card" ? ["card-scope-v1", null] : null];

    let tokensForRequest;
    function loadTokens() {
      const store = contextRead ?? inspect;
      if (typeof store?.identity !== "function") throw new CoreError("capability_unavailable");
      return tokensForRequest ??= uow.run(scope.owner, { readOnly: true }, async tx =>
        findTokens(await store.identity(tx)));
    }
    const rawRequested = selected("raw");
    const rawAvailable = capabilities.rawArchive && raw;
    const searchRaw = rawRequested && query && rawAvailable;
    const cardRequested = selected("card");
    const loadCardVisibility = cardVisibilityLoader(documentCards);
    const cardAvailable = capabilities.documentCardSearch && documentCardCandidates && loadCardVisibility;
    const searchCards = cardRequested && query && cardAvailable;

    let sharedEmbedding;
    let firstEmbedding;
    async function rankingEmbedding(page, tokens) {
      if (page.model === null) return undefined;
      try {
        if (embedQuery) {
          sharedEmbedding ??= (async () => {
            await gate.assertOpen(scope.owner, "dispatch");
            return embedRecallQuery(embedQuery, scope.owner, query);
          })();
          const embedding = await sharedEmbedding;
          if (await tokens?.mac(embedding.model) === page.model) return embedding;
        }
      } catch {
        // A continuation needs the ranking path from its first page.
      }
      throw new CoreError("cursor_stale");
    }

    let memory = { layer: notSearched() };
    if (selected("memory")) {
      let wrongModel = false;
      try {
        const tokens = paging ? await loadTokens() : undefined;
        const request = binding("memory");
        const page = tokens ? await tokens.read(cursors?.memory, request, "memory") : null;
        if (page?.model && (!embedQuery || !capabilities.semanticRetrieval || !storage.vector)) {
          throw new CoreError("invalid_cursor");
        }
        // Capture the embedding as recall computes it and check a hybrid
        // continuation's model before sending the vector to the memory index.
        let search = paging ? pageMemories : searchMemories;
        if (embedQuery && (paging ? query : searchRaw || searchCards)) search = prepareRecallSearch({
          ...(paging ? memoryDeps : deps),
          embedQuery: {
            async embedQuery(owner, text, options) {
              sharedEmbedding ??= embedQuery.embedQuery(owner, text, options);
              const embedding = await sharedEmbedding;
              firstEmbedding = embedding;
              if (page?.model && page.model !== await tokens?.mac(embedding.model)) {
                wrongModel = true;
                throw new CoreError("invalid_cursor");
              }
              return embedding;
            },
          },
        }, paging);
        const result = await search(scope, query, { cursor: page?.position ?? null, limit, mode: "search" }, filters);
        const inner = result.nextCursor;
        let nextCursor = null;
        if (tokens && inner !== null) {
          // Lexical fallback and recent use no embedding on later pages.
          const position = (decodeCursor(inner));
          nextCursor = await tokens.write({
            position: inner, state: null, model: query && position.at(-1) === "hybrid" && firstEmbedding
              ? await tokens.mac(firstEmbedding.model) : null,
          }, request);
        }
        const deliver = result.deliver;
        memory = {
          layer: { status: "ok", count: 0, ...(paging && { nextCursor }) },
          ...(deliver && { deliver: async tx => (await deliver(tx)).items }),
        };
      } catch (error) {
        memory = { layer: unavailable(wrongModel ? new CoreError("invalid_cursor") : error, paging) };
      }
    }

    let rawLayer = { layer: notSearched(rawRequested && !rawAvailable) };
    if (searchRaw || cursors?.raw !== undefined) {
      try {
        const tokens = paging ? await loadTokens() : undefined;
        const request = binding("raw");
        const page = tokens ? await tokens.read(cursors?.raw, request, "raw") : null;
        if (searchRaw) {
          const embedding = page ? await rankingEmbedding(page, tokens) : firstEmbedding;
          const offset = Number(page?.position ?? 0);
          const { ranked, layer } = await uow.run(scope.owner, { readOnly: true }, async tx => {
            const result = await searchRaw.raw(tx, readScope, query, "search",
              { limit, ...(paging && { offset }), ...(embedding?.vector && { queryVector: embedding.vector }) });
            const state = tokens && result.page
              ? await tokens.mac(JSON.stringify([result.page.state, result.coverage.complete])) : null;
            if (page && state !== page.state) throw new CoreError("cursor_stale");
            const nextCursor = tokens && state && result.page?.hasMore ? await tokens.write({
              position: offset + limit, state, model: embedding?.vector ? await tokens.mac(embedding.model) : null,
            }, request) : null;
            const layer = { status: "ok", count: 0, ...(paging && { nextCursor }) };
            if (result.coverage.complete === false) layer.code = "index_unavailable";
            const ranked = result.segments.map(segment => ({
              ref: segment.ref, score: segment.score, version: rawVersion(segment, result.witnesses?.get(segment.ref.id)),
            }));
            return { ranked, layer };
          });
          rawLayer = {
            layer,
            async deliver(tx) {
              if (!ranked.length) return [];
              if (!fence.readVisibleRaw) throw new CoreError("capability_unavailable");
              const versions = new Map(ranked.map(({ ref, version }) => [canonicalKey(ref), version]));
              const rows = await fence.readVisibleRaw(tx, readScope, ranked.map(({ ref }) => ref), (current, witness) => {
                const version = versions.get(canonicalKey(current.ref));
                return version !== undefined && rawVersion(current, witness).every((value, i) => value === version[i]);
              });
              const byRef = new Map(rows.map(row => [canonicalKey(row.ref), row]));
              const items = [];
              for (const { ref, score } of ranked) {
                const row = byRef.get(canonicalKey(ref));
                if (row) items.push({ ...row, score });
              }
              return items;
            },
          };
        } else if (page) throw new CoreError("cursor_stale");
      } catch (error) {
        rawLayer = { layer: unavailable(error, paging) };
      }
    }

    let card = { layer: notSearched(cardRequested && query.length > 0 && !cardAvailable) };
    if (searchCards || cursors?.card !== undefined) {
      try {
        const tokens = paging ? await loadTokens() : undefined;
        const request = binding("card");
        const page = tokens ? await tokens.read(cursors?.card, request, "card") : null;
        if (searchCards && documentCards && documentCardCandidates && loadCardVisibility) {
          const pool = FUSION_PRESETS.hosted.pool;
          const embedding = page ? await rankingEmbedding(page, tokens) : firstEmbedding;
          const offset = Number(page?.position ?? 0);
          const { pageCards, nextCursor } = await uow.run(scope.owner, { readOnly: true }, async tx => {
            const words = await documentCardCandidates.lexical(tx, readScope, query, pool, {});
            const semantic = embedding?.vector && embedding.model
              ? await documentCardCandidates.vector(tx, readScope, embedding.vector, embedding.model, pool)
              : null;
            const vectorRows = semantic?.coverage.complete === true ? semantic.rows : null;
            const refs = [...words.rows, ...(semantic?.rows ?? [])].map(({ ref }) => ref);
            const inputs = await loadCardVisibility(tx, scope, refs);
            const byRef = new Map(refs.map((ref, i) => [ref, inputs[i]]));
            const load = ref => {
              const input = byRef.get(ref);
              return input && ref.namespace === scope.namespace ? { ...input, requestedScope: scope } : null;
            };
            const { rows: cardLexical } = await visibleDocumentCardRows(words.rows, load);
            const cardVector = vectorRows && (await visibleDocumentCardRows(vectorRows, load)).rows;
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
            }, request) : null;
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
          card = {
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
        } else if (page) throw new CoreError("cursor_stale");
      } catch (error) {
        card = { layer: unavailable(error, paging) };
      }
    }
    async function deliver(tx) {
      const memories = await deliverLayer(memory, paging, tx);
      const cards = await deliverLayer(card, paging, tx);
      const segments = await deliverLayer(rawLayer, paging, tx);
      return {
        memories: memories.items, cards: cards.items, raw: segments.items,
        layers: { memory: memories.layer, card: cards.layer, raw: segments.layer },
      };
    }
    if (!memory.deliver && !card.deliver && !rawLayer.deliver) return deliver();

    // All delivery checks observe the same snapshot, opened after every
    // searched layer has finished ranking.
    try {
      return await uow.run(scope.owner, { readOnly: true }, deliver);
    } catch (error) {
      // A transaction failure invalidates all layers that depended on it.
      if (memory.deliver) memory = { layer: unavailable(error, paging) };
      if (card.deliver) card = { layer: unavailable(error, paging) };
      if (rawLayer.deliver) rawLayer = { layer: unavailable(error, paging) };
      return deliver();
    }
  });
  // A null query leaves both the raw and card arrays empty.
  return (find);
}
