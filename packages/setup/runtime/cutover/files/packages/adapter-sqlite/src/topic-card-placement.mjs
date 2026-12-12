import { readMaskedProjection } from "./masked-read.mjs";
import { CoreError, REOFFERS, TOPIC_RETRYABLE_CODES, isErrorCode } from "../../core/src/index.mjs";
import { contextEpochs } from "./context-read-state.mjs";
import { cardWhere, decodeCard, readCardGeneration, readCardRow } from "./document-card-rows.mjs";
import { cardPlacementInput, placementArray, placementBatchLimit, placementCardGuards, validateLimit } from "./placement-input.mjs";
import { placementPort } from "./placement-visibility.mjs";
import { invalidInput, scopeKey, validateId, writeTime } from "./storage-values.mjs";

/** @import { CardPlacementProposal, Scope, StoredDocumentCardRecord, Topic, TopicStore, Tx } from "@cairn-ink/core/ports" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { CardWrite, Row } from "./document-card-rows.mjs" */
/** @import { TopicOptions } from "./topics.mjs" */
/** @typedef {ReturnType<typeof import("./document-card-visibility.mjs").createCardVisibility>} CardReaders */
/** @import { RegroupMaskCache } from "./masked-read.mjs" */
/** @typedef {Pick<CardReaders, "inputReader" | "fileableBatch"> &
 * Partial<Pick<CardReaders, "dispositionBatch" | "hasMaskedCardFacts">>} CardVisibility */
/** @typedef {ReturnType<typeof import("./index-revisions.mjs").createIndexRevisions>} Index */
/** @typedef {Pick<TopicStore, "applyCardPlacement" | "dropCard" | "forCard" | "forCards" | "markCardsFailed" | "pendingCards">} CardPlacement */
/** @typedef {StoredDocumentCardRecord["sourceMemories"]} CardSources */
/** @typedef {{ id: string, placedAtUs: bigint }} CardMember */

const write = { write: true };
// Outcome markers keep the unfiled count in attempts. An unfiled marker can
// carry a separate failure count and code after a failed retry.
const unfiledCode = "unfiled";
const filedCode = "filed";
const droppedCode = "dropped";

/** @param {unknown} code */
function isUnfiledRetry(code) {
  return typeof code === "string" && (code === unfiledCode || code.startsWith(unfiledCode + ":"));
}

/** @param {Row | undefined} row */
function unfiledAttempts(row) {
  return row && (isUnfiledRetry(row.code) || row.code === filedCode || row.code === droppedCode)
    ? Number(row.attempts) : 0;
}

/** @param {Row | undefined} row @param {boolean} hasOutcome */
function cardOfferState(row, hasOutcome) {
  if (isUnfiledRetry(row?.code)) return unfiledAttempts(row);
  if (!hasOutcome) return null;
}

/** @param {Connection} db */
function retryRows(db) {
  return {
    read: db.prepare(`SELECT code, attempts, failed_at_ms FROM cairn_document_card_failures WHERE ${cardWhere} AND content_hash = ?`),
    write: db.prepare(`INSERT INTO cairn_document_card_failures VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (owner_id, namespace_key, card_id) DO UPDATE SET content_hash = excluded.content_hash,
        code = excluded.code, attempts = excluded.attempts, failed_at_ms = excluded.failed_at_ms`),
  };
}

/** @param {Connection} db */
function cardOutcome(db) {
  return db.prepare(`SELECT 1 FROM cairn_document_card_outcomes WHERE ${cardWhere} AND content_hash = ?`);
}

/** @param {Connection} db */
function putOutcome(db) {
  return db.prepare(`INSERT INTO cairn_document_card_outcomes VALUES (?, ?, ?, ?)
    ON CONFLICT (owner_id, namespace_key, card_id) DO UPDATE SET content_hash = excluded.content_hash`);
}

/** @param {Connection} db @param {Scope} scope @param {string} id */
export function clearCardPlacement(db, scope, id) {
  const keys = [...scopeKey(scope), id];
  db.prepare(`DELETE FROM cairn_document_card_outcomes WHERE ${cardWhere}`).run(...keys);
  db.prepare(`DELETE FROM cairn_document_card_failures WHERE ${cardWhere}`).run(...keys);
}

/** @param {Connection} db @param {Scope} scope @param {CardVisibility} visibility @param {boolean} [originalOnly] @param {RegroupMaskCache} [cache] */
export function cardReader(db, scope, visibility, originalOnly = false, cache) {
  const input = visibility.inputReader(db, scope, originalOnly, cache);
  /** @param {Row | undefined} row */
  return row => {
    if (row?.state !== "active") return null;
    const card = decodeCard(db, scope, row);
    return { card, input: input(card) };
  };
}

/** Prepare same-snapshot evidence before releasing the port's synchronous SQL scope.
 * @param {Connection} db @param {Scope} scope @param {CardVisibility} visibility
 * @param {boolean} [originalOnly] @param {RegroupMaskCache} [cache]
 */
export function cardTopicMembers(db, scope, visibility, originalOnly = false, cache) {
  const load = cardReader(db, scope, visibility, originalOnly, cache);
  /** @type {Map<string, ReturnType<typeof load>>} */
  const cards = new Map();
  return db.prepare(`SELECT m.topic_id, m.card_id, CAST(m.placed_at_us AS TEXT) AS time
    FROM cairn_document_card_memberships m JOIN cairn_document_card_outcomes o USING (owner_id, namespace_key, card_id)
    JOIN cairn_document_cards c ON c.owner_id = o.owner_id AND c.namespace_key = o.namespace_key AND c.id = o.card_id
    WHERE m.owner_id = ? AND m.namespace_key = ? AND c.state = 'active' AND c.content_hash = o.content_hash
    ORDER BY m.placed_at_us DESC, m.card_id DESC`).all(...scopeKey(scope)).flatMap(({ topic_id, card_id, time }) => {
    const id = String(card_id);
    if (!cards.has(id)) cards.set(id, load(readCardRow(db, scope, id)));
    const evidence = cards.get(id);
    return evidence ? [{ evidence, topic: String(topic_id), member: { id, placedAtUs: BigInt(String(time)) } }] : [];
  });
}

/** @param {ReturnType<typeof cardTopicMembers>} rows @param {CardVisibility} visibility
 * @param {Set<string>} [protectedMembers] @param {RegroupMaskCache} [cache] */
export async function visibleCardTopicMembers(rows, visibility, protectedMembers, cache) {
  /** @type {Map<string, CardMember[]>} */
  const groups = new Map();
  const check = protectedMembers && visibility.dispositionBatch?.(cache);
  const fileable = check ? undefined : visibility.fileableBatch(cache);
  /** @type {Map<string, Awaited<ReturnType<NonNullable<typeof check>>>>} */
  const seen = new Map();
  for (const { evidence, topic, member } of rows) {
    const { id } = member;
    const { input, card } = evidence;
    if (!seen.has(id)) seen.set(id, check ? await check(input, card) : await fileable?.(input, card) ? "visible" : null);
    const disposition = seen.get(id);
    if (disposition === "masked-only" || disposition === "unavailable") protectedMembers?.add(topic);
    if (disposition !== "visible") continue;
    const group = groups.get(topic) ?? [];
    if (group.length === 0) groups.set(topic, group);
    group.push(member);
  }
  return groups;
}

/** @param {Port} port @param {Index} index @param {CardVisibility} visibility @param {() => number} now
 * @param {TopicOptions} options
 * @param {{catalog(db: Connection, scope: Scope, maskedRead: import("./masked-read.mjs").MaskRead): ReturnType<typeof import("./topics.mjs").prepareTopicCatalog>,
 *   titleSourceReader(db: Connection, scope: Scope, maskedRead: import("./masked-read.mjs").MaskRead): (links: CardSources) => CardSources,
 *   create(db: Connection, scope: Scope, items: CardPlacementProposal["items"], cards: CardWrite[], contributors: CardWrite[]): {
 *     createdTopics: Topic[], topicIds(item: CardPlacementProposal["items"][number]): string[],
 *   }}} topics @returns {CardPlacement}
 */
export function createTopicCardPlacement(port, index, visibility, now, { topicRetryAfterMs = 3_600_000, topicMaxAttempts = 3 }, { catalog, titleSourceReader, create }) {
  const access = placementPort(port);

  /** @param {unknown} code @param {number} attempts */
  const retryable = (code, attempts) => isErrorCode(code) && TOPIC_RETRYABLE_CODES.includes(code) && attempts < topicMaxAttempts;

  /** @param {Connection} db @param {Scope} scope */
  function visibilityStamp(db, scope) {
    return JSON.stringify([readCardGeneration(db, scope),
      contextEpochs(db, { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] })]);
  }

  /** @param {Tx} tx @param {Scope} callerScope @param {readonly string[]} ids */
  async function annotations(tx, callerScope, ids) {
    const { candidates, catalogView } = await readMaskedProjection(maskedRead => access(tx, callerScope, {}, (db, scope) => {
      const batch = placementArray(ids, 100);
      validateLimit(batch.length);
      if (batch.some(id => typeof id !== "string")) invalidInput();
      const keys = scopeKey(scope);
      const load = cardReader(db, scope, visibility);
      const outcome = db.prepare(`SELECT content_hash FROM cairn_document_card_outcomes WHERE ${cardWhere}`);
      const membership = db.prepare(`SELECT topic_id FROM cairn_document_card_memberships WHERE ${cardWhere} ORDER BY topic_id`);
      const catalogView = catalog(db, scope, maskedRead);
      const titles = new Map(catalogView.topics.filter(topic => topic.level === "L1").map(topic => [topic.id, topic]));
      const candidates = [...new Set(batch)].flatMap(cardId => {
        if (!cardId || /[\u0000\uD800-\uDFFF]/u.test(cardId)) return [];
        const row = readCardRow(db, scope, cardId);
        const evidence = row?.state === "active" && row.content_hash === outcome.get(...keys, cardId)?.content_hash && load(row);
        if (!evidence) return [];
        const topics = membership.all(...keys, cardId).flatMap(({ topic_id }) => titles.get(String(topic_id)) ?? []);
        return [{ cardId, evidence, topics }];
      });
      return { candidates, catalogView };
    }));
    await catalogView.verify();
    const result = [];
    const fileable = visibility.fileableBatch();
    for (const { cardId, evidence, topics } of candidates) {
      if (await fileable(evidence.input, evidence.card)) result.push({ cardId, topics: topics.map(({ id, title }) => ({ id, title })) });
    }
    return result;
  }

  return {
    async pendingCards(tx, callerScope, { limit, cardIds, includeTitleSources, includeOfferState }) {
      const candidates = await access(tx, callerScope, {}, (db, scope) => {
        validateLimit(limit, placementBatchLimit);
        const selected = cardIds === undefined ? null : placementArray(cardIds, placementBatchLimit);
        selected?.forEach(validateId);
        const ids = selected === null ? null : JSON.stringify(selected);
        const load = cardReader(db, scope, visibility);
        const rows = db.prepare(`SELECT c.id, c.origin, c.title, c.body, c.content_hash, c.source_at_ms, c.stale, c.state,
            o.card_id AS outcome_id, f.code, f.attempts, f.failed_at_ms FROM cairn_document_cards c
          LEFT JOIN cairn_document_card_failures f ON f.owner_id = c.owner_id AND f.namespace_key = c.namespace_key
            AND f.card_id = c.id AND f.content_hash = c.content_hash
          LEFT JOIN cairn_document_card_outcomes o ON o.owner_id = c.owner_id AND o.namespace_key = c.namespace_key
            AND o.card_id = c.id AND o.content_hash = c.content_hash
          WHERE c.owner_id = ? AND c.namespace_key = ? AND c.state = 'active'
            AND (o.card_id IS NULL OR f.code = ? OR f.code LIKE ?)
            AND (? IS NULL OR c.id IN (SELECT value FROM json_each(?)))
          ORDER BY o.card_id IS NOT NULL, c.created_at_ms, c.id`)
          .all(...scopeKey(scope), unfiledCode, unfiledCode + ":%", ids, ids);
        let nowMs;
        return rows.flatMap(row => {
          if (row.code !== null) {
            const [, failures, code] = String(row.code).split(":");
            const unfiled = isUnfiledRetry(row.code);
            const attempts = Number(row.attempts);
            const eligible = unfiled
              ? attempts < topicMaxAttempts && (code === undefined || retryable(code, Number(failures)))
              : retryable(row.code, attempts);
            const reopen = unfiled && code === undefined && attempts <= REOFFERS;
            if (!eligible || (!reopen && (nowMs ??= now()) - Number(row.failed_at_ms) < topicRetryAfterMs)) return [];
          }
          const candidate = load(row);
          return candidate ? [{ ...candidate, offerState: cardOfferState(row, row.outcome_id !== null) }] : [];
        });
      });
      /** @type {typeof candidates} */
      const result = [];
      const check = visibility.dispositionBatch?.();
      const fileable = check ? undefined : visibility.fileableBatch();
      /** @param {typeof candidates[number]} candidate */
      const guardFor = ({ card: { id: cardId, contentHash }, offerState }) => ({
        cardId, contentHash, ...(includeOfferState && { offerState }),
      });
      for (const candidate of candidates) {
        const { input, card } = candidate;
        const disposition = check ? await check(input, card) : await fileable?.(input, card) ? "visible" : null;
        if (disposition === "visible") result.push(candidate);
        if (result.length === limit) break;
      }
      return includeTitleSources && result.length
        ? await readMaskedProjection(maskedRead => access(tx, callerScope, {}, (db, scope) => {
          const titleSources = titleSourceReader(db, scope, maskedRead);
          return result.map(candidate => ({ ...guardFor(candidate), titleSources: titleSources(candidate.card.sourceMemories) }));
        }))
        : result.map(guardFor);
    },

    async applyCardPlacement(tx, callerScope, basedOn, proposal) {
      const snapshot = await access(tx, callerScope, write, (db, scope) => {
        const { indexRevision, guards, items } = cardPlacementInput(basedOn, proposal);
        if (indexRevision !== index.start(db, tx)) throw new CoreError("topic_index_moved");
        const load = cardReader(db, scope, visibility);
        const evidence = items.map(({ cardId }) => {
          const candidate = load(readCardRow(db, scope, cardId));
          if (!candidate || candidate.card.contentHash !== guards.get(cardId)?.contentHash) throw new CoreError("revision_conflict");
          return candidate;
        });
        return { scope, items, evidence, guards, indexRevision: index.current(db, tx), version: visibilityStamp(db, scope) };
      });
      const { scope, items, evidence, guards, indexRevision, version } = snapshot;
      const check = visibility.dispositionBatch?.();
      const fileable = check ? undefined : visibility.fileableBatch();
      const verified = await Promise.all(evidence.map(async ({ input, card }) =>
        check ? await check(input, card) : await fileable?.(input, card) ? "visible" : null));
      return access(tx, scope, write, (db, scope) => {
        if (indexRevision !== index.current(db, tx)) throw new CoreError("topic_index_moved");
        if (verified.some(disposition => disposition === null || disposition === "original-hidden") ||
            version !== visibilityStamp(db, scope)) throw new CoreError("revision_conflict");
        const keys = scopeKey(scope);
        const retry = retryRows(db);
        const priorRetries = evidence.map(({ card }) => retry.read.get(...keys, card.id, card.contentHash));
        if (priorRetries.some(row => row?.code === droppedCode)) throw new CoreError("revision_conflict");
        const outcome = cardOutcome(db);
        const stale = new Set();
        /** @type {string[]} */
        const skipped = [];
        const fresh = items.flatMap((item, i) => {
          const { card } = evidence[i];
          const before = priorRetries[i];
          if (verified[i] !== "visible") {
            skipped.push(card.id);
            return [];
          }
          const offerState = guards.get(card.id)?.offerState;
          if (offerState !== undefined && cardOfferState(before, !!outcome.get(...keys, card.id, card.contentHash)) !== offerState) {
            stale.add(card.id);
            return [];
          }
          return [{ item, card, before }];
        });
        if (!fresh.length && skipped.length) return { placed: [], createdTopics: [], skipped };
        if (!fresh.length) throw new CoreError("revision_conflict");
        const { createdTopics, topicIds } = create(db, scope, fresh.map(({ item }) => item), fresh.map(({ card }) => card), evidence.map(({ card }) => card));
        const placed = fresh.map(({ item }) => ({ cardId: item.cardId, topicIds: topicIds(item) }));
        const put = putOutcome(db);
        const clearRetry = db.prepare(`DELETE FROM cairn_document_card_failures WHERE ${cardWhere}`);
        const memberships = db.prepare(`SELECT topic_id, CAST(placed_at_us AS TEXT) AS time
          FROM cairn_document_card_memberships WHERE ${cardWhere}`);
        const remove = db.prepare(`DELETE FROM cairn_document_card_memberships WHERE ${cardWhere}`);
        const add = db.prepare("INSERT INTO cairn_document_card_memberships VALUES (?, ?, ?, ?, ?)");
        let changed = createdTopics.length > 0, time;
        for (const [i, { cardId, topicIds }] of placed.entries()) {
          const previous = new Map(memberships.all(...keys, cardId)
            .map(({ topic_id, time }) => [String(topic_id), BigInt(String(time))]));
          const { card: { contentHash }, before } = fresh[i];
          const attempts = unfiledAttempts(before);
          if (!topicIds.length && attempts >= topicMaxAttempts) {
            throw new CoreError("revision_conflict");
          }
          put.run(...keys, cardId, contentHash);
          if (!topicIds.length) {
            retry.write.run(...keys, cardId, contentHash, unfiledCode, attempts + 1, (time ??= writeTime(now())).updatedAtMs);
          } else if (attempts) {
            retry.write.run(...keys, cardId, contentHash, filedCode, attempts, Number(before?.failed_at_ms));
          } else clearRetry.run(...keys, cardId);
          if (topicIds.length === previous.size && topicIds.every(id => previous.has(id))) continue;
          remove.run(...keys, cardId);
          for (const id of topicIds) add.run(...keys, cardId, id, previous.get(id) ?? (time ??= writeTime(now())).updatedAtUs);
          changed = true;
        }
        if (changed) index.markDirty(db, tx);
        return { placed, createdTopics, ...(skipped.length && { skipped }),
          ...(stale.size && { stale: [...stale].map(cardId => ({ cardId, code: /** @type {const} */ ("revision_conflict") })) }) };
      });
    },

    async markCardsFailed(tx, callerScope, ids, code, observed) {
      const check = visibility.dispositionBatch?.();
      /** @param {Connection} db @param {Scope} scope @param {Set<string>} unique
       * @param {ReturnType<typeof placementCardGuards> | undefined} guards
       * @param {Map<string, Awaited<ReturnType<NonNullable<typeof check>>>>} [dispositions] */
      function record(db, scope, unique, guards, dispositions) {
        const keys = scopeKey(scope);
        const outcome = cardOutcome(db);
        const retry = retryRows(db);
        let failedAtMs;
        for (const id of unique) {
          const row = readCardRow(db, scope, id);
          if (row?.state !== "active") continue;
          const { content_hash: hash } = row;
          const disposition = dispositions?.get(id);
          if (disposition === "masked-only" || disposition === "unavailable") continue;
          const before = retry.read.get(...keys, id, hash);
          const hasOutcome = !!outcome.get(...keys, id, hash);
          const guard = guards?.get(id);
          if (guard && (guard.contentHash !== hash || (guard.offerState !== undefined &&
              cardOfferState(before, hasOutcome) !== guard.offerState))) continue;
          if (hasOutcome) {
            if (!isUnfiledRetry(before?.code)) continue;
            const failures = Number(String(before?.code).split(":")[1] ?? 0);
            const receipt = [unfiledCode, Math.min(failures + 1, 3), code].join(":");
            retry.write.run(...keys, id, hash, receipt, unfiledAttempts(before), failedAtMs ??= now());
          } else {
            retry.write.run(...keys, id, hash, code, Number(before?.attempts ?? 0) + 1, failedAtMs ??= now());
          }
        }
      }
      const snapshot = await access(tx, callerScope, write, (db, scope) => {
        if (!isErrorCode(code)) invalidInput();
        const batch = placementArray(ids, Number.MAX_SAFE_INTEGER, false);
        for (const id of batch) validateId(id);
        const unique = new Set(batch);
        const guards = observed && placementCardGuards(observed, unique.size);
        if (guards && (guards.size !== unique.size || [...unique].some(id => !guards.has(id)))) invalidInput();
        try {
          if (check && visibility.hasMaskedCardFacts?.(db, scope)) {
            const load = cardReader(db, scope, visibility);
            const candidates = [...unique].flatMap(id => {
              const candidate = load(readCardRow(db, scope, id));
              return candidate ? [candidate] : [];
            });
            return { unique, guards, candidates, version: visibilityStamp(db, scope) };
          }
        } catch {
          return;
        }
        record(db, scope, unique, guards);
      });
      if (!snapshot || !check) return;
      let dispositions;
      try {
        dispositions = new Map(await Promise.all(snapshot.candidates.map(async ({ input, card }) =>
          /** @type {const} */ ([card.id, await check(input, card)]))));
      } catch {
        return;
      }
      return access(tx, callerScope, write, (db, scope) => {
        let version;
        try {
          version = visibilityStamp(db, scope);
        } catch {
          return;
        }
        if (snapshot.version === version) record(db, scope, snapshot.unique, snapshot.guards, dispositions);
      });
    },

    async forCard(tx, scope, cardId) {
      const [card] = await annotations(tx, scope, [cardId]);
      return card?.topics.map(({ id }) => id) ?? [];
    },

    forCards: annotations,

    dropCard(tx, callerScope, id) {
      return access(tx, callerScope, write, (db, scope) => {
        validateId(id);
        const keys = [...scopeKey(scope), id];
        const dropped = Number(db.prepare(`DELETE FROM cairn_document_card_memberships WHERE ${cardWhere}`).run(...keys).changes);
        const row = readCardRow(db, scope, id);
        if (row?.state === "active") {
          const retry = retryRows(db);
          const before = retry.read.get(...keys, row.content_hash);
          if (before?.code !== droppedCode) {
            putOutcome(db).run(...keys, row.content_hash);
            retry.write.run(...keys, row.content_hash, droppedCode, unfiledAttempts(before), Number(before?.failed_at_ms ?? 0));
          }
        }
        if (dropped) index.advanceDerived(db, tx);
        return { dropped };
      });
    },
  };
}
