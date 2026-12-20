import { createRegroupMaskReads, hasOwnerMaskedFacts, readMaskedProjection } from "./masked-read.mjs";
import { regroupReadOptions, regroupReadVersion, regroupStorageVersion } from "./uow.mjs";
import { randomUUID } from "node:crypto";
import {
  coalesceNewTopics, compareCatalogTopics, compareHostedTopicIds, compareHostedTopicMembers, compareHostedTopics,
  compareSortKey, compareUnfiled, compareUtf8, CoreError, REOFFERS, TOPIC_RETRYABLE_CODES, hostedTopicListPage, hostedTopicMemberPage,
  isErrorCode, parseTitleCardSources, planTopicRegroup, uniqueTitleCardSources, readUnfiledCursor, titleKey, topicRegroupSnapshot, unfiledDigestInput, unfiledPage, validHostedTopicId,
} from "@cairn-ink/core";
import { decodeJson } from "./memory-rows.mjs";
import { placementArray, placementBatchLimit, placementInput, placementMemoryGuards, topicPage, validateLimit } from "./placement-input.mjs";
import { exactScope, placementPort } from "./placement-visibility.mjs";
import { invalidInput, scopeKey, sha256, writeFence, writeTime } from "./storage-values.mjs";
import { cardReader, cardTopicMembers, createTopicCardPlacement, visibleCardTopicMembers } from "./topic-card-placement.mjs";

import { SQLITE_PHYSICAL_VERSION } from "./schema/layout.mjs";
import { legacyTopicTitleCardSources } from "./schema/placement-relations.mjs";

/** @typedef {Parameters<typeof createTopicCardPlacement>[2]} CardVisibility */
/** @import { RegroupMaskCache } from "./masked-read.mjs" */
/** @import { TopicTitleCardSource } from "@cairn-ink/core/ports" */
/** @import { PlacementItem } from "@cairn-ink/core" */
/** @import { SQLOutputValue } from "node:sqlite" */

/** @import { CardPlacementProposal, HostedTopicMemberPage, HostedTopicPage, Scope, Topic, TopicMemberPage, TopicPage, TopicRegroupSnapshot, TopicTitleSource, Tx } from "@cairn-ink/core/ports" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { PlacementVisibility, ScopedVisibility } from "./placement-visibility.mjs" */
/** @typedef {ReturnType<typeof import("./index-revisions.mjs").createIndexRevisions>} IndexRevisions */
/** @import { TopicOptions } from "./topics.d.mts" */
/** @typedef {{ id: string, placedAtUs: bigint }} Member */
/** @typedef {PlacementItem | CardPlacementProposal["items"][number]} Item */
/** @typedef {{ code: string, attempts: number, failedAtMs: number }} MemoryFailure */

export const MAX_ISLANDS = 8;

const write = { write: true };
const currentPersonalMemory = "m.owner_id = ? AND m.namespace_key = ? AND m.deleted = 0 AND m.historical = 0";
const currentOutcome = `(o.owner_id, o.namespace_key, o.memory_id, o.revision) =
  (m.owner_id, m.namespace_key, m.id, m.revision)`;
const currentFailure = `(f.owner_id, f.namespace_key, f.memory_id, f.revision) =
  (m.owner_id, m.namespace_key, m.id, m.revision)`;

// A tagged retry row stores remaining offers in attempts, and any independent
// provider failure count and error in code. Old outcomes have no such tag.
const unfiledCode = "unfiled";
const pendingOutcome = `(o.revision IS NULL OR
  (f.attempts > 0 AND (f.code = '${unfiledCode}' OR f.code LIKE '${unfiledCode}:%')))`;

/** @param {Record<string, SQLOutputValue>} [row]
 * @returns {{ reoffers: number, failure?: MemoryFailure }} */
function readMemoryRetry(row) {
  if (typeof row?.code !== "string") return { reoffers: 0 };
  const attempts = Number(row.attempts);
  const failedAtMs = Number(row.failed_at_ms);
  const [status, failures, code] = row.code.split(":");
  if (status !== unfiledCode) return { reoffers: 0, failure: { code: row.code, attempts, failedAtMs } };
  return { reoffers: attempts, ...(code && { failure: { code, attempts: Number(failures), failedAtMs } }) };
}

/** @param {Connection} db */
function memoryRetryRows(db) {
  const where = exactScope + " AND memory_id = ? AND revision = ?";
  return {
    read: db.prepare(`SELECT code, attempts, failed_at_ms FROM cairn_topic_failures WHERE ${where}`),
    clear: db.prepare(`DELETE FROM cairn_topic_failures WHERE ${where}`),
    write: db.prepare(`INSERT INTO cairn_topic_failures VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (owner_id, namespace_key, memory_id) DO UPDATE SET
        revision = excluded.revision, code = excluded.code, attempts = excluded.attempts, failed_at_ms = excluded.failed_at_ms`),
  };
}

/** @param {Connection} db */
function memoryOutcomeRevision(db) {
  return db.prepare(`SELECT revision FROM cairn_topic_outcomes WHERE ${exactScope} AND memory_id = ?`);
}

/** @param {ReturnType<typeof memoryRetryRows>} rows @param {ReturnType<typeof scopeKey>} keys
 * @param {string} memoryId @param {number} revision @param {number} reoffers @param {MemoryFailure} [failure] */
function writeMemoryRetry(rows, keys, memoryId, revision, reoffers, failure) {
  if (reoffers > 0) {
    const code = failure ? `${unfiledCode}:${failure.attempts}:${failure.code}` : unfiledCode;
    rows.write.run(...keys, memoryId, revision, code, reoffers, failure?.failedAtMs ?? 0);
  } else if (failure) {
    rows.write.run(...keys, memoryId, revision, failure.code, failure.attempts, failure.failedAtMs);
  } else {
    rows.clear.run(...keys, memoryId, revision);
  }
}

/** @param {ScopedVisibility} visible @param {string} id */
function current(visible, id) {
  const row = visible(id);
  return row?.historical ? undefined : row;
}

/** @param {import("@cairn-ink/core/ports").StoredDocumentCardRecord["sourceMemories"]} links
 * @param {ScopedVisibility} visible */
function cardTitleSources(links, visible) {
  return links.filter(({ id, revision }) => current(visible, id)?.revision === revision);
}

/** @param {Connection} db @param {Scope} scope @param {ScopedVisibility} visible */
export function topicMembershipReader(db, scope, visible) {
  const keys = scopeKey(scope);
  const outcome = db.prepare(`SELECT revision FROM cairn_topic_outcomes WHERE ${exactScope} AND memory_id = ?`);
  const topics = db.prepare(`SELECT topic_id FROM cairn_topic_memberships
    WHERE ${exactScope} AND memory_id = ? ORDER BY topic_id`);
  return (/** @type {string} */ id) => {
    const row = current(visible, id);
    if (!row || outcome.get(...keys, id)?.revision !== row.revision) return null;
    return topics.all(...keys, id).map(({ topic_id }) => String(topic_id));
  };
}

/** @param {Connection} db @param {Scope} scope @param {ScopedVisibility} visible @param {string[]} ids @param {CardVisibility} [cardVisibility] */
export function inspectTopics(db, scope, visible, ids, cardVisibility) {
  if (!ids.length) return async () => [];
  const keys = scopeKey(scope);
  const rows = db.prepare(`SELECT id, revision, title FROM cairn_topics WHERE ${exactScope}
    AND id IN (SELECT value FROM json_each(?)) ORDER BY wire_order, id`).all(...keys, JSON.stringify(ids));
  if (!rows.length) return async () => [];
  const hidden = hiddenTopicTitles(db, keys, visible, rows.map(({ id }) => String(id)));
  const topics = rows.map(({ id, revision, title }) => ({
    id: String(id), mocRevision: Number(revision), title: hidden.has(id) || title === null ? null : String(title),
  }));
  const { verify } = prepareTopicTitleProofs(db, scope, topics, cardVisibility);
  return async () => {
    await verify();
    return topics;
  };
}

/** @param {Connection} db */
function hasCardProvenance(db) {
  return db.prepare("SELECT user_version FROM pragma_user_version").get()?.user_version === SQLITE_PHYSICAL_VERSION;
}

/** @param {Connection} db @param {Scope} scope @param {string} id @param {TopicTitleCardSource[]} sources */
function writeCardProvenance(db, scope, id, sources) {
  if (!hasCardProvenance(db)) throw new CoreError("capability_unavailable");
  db.prepare(`INSERT INTO cairn_topic_title_card_provenance (owner_id, namespace_key, topic_id, card_sources) VALUES (?, ?, ?, ?)
    ON CONFLICT (owner_id, namespace_key, topic_id) DO UPDATE SET card_sources = excluded.card_sources, retired = 0`)
    .run(...scopeKey(scope), id, JSON.stringify(sources));
}

/** @param {Connection} db @param {ReturnType<typeof scopeKey>} keys
 * @param {ScopedVisibility} visible @param {string[]} [ids]
 * @param {{sources: Set<string>, topics: Set<string>}} [denied]
 */
function hiddenTopicTitles(db, keys, visible, ids, denied) {
  const selection = ids ? " AND topic_id IN (SELECT value FROM json_each(?))" : "";
  return new Set(db.prepare(`SELECT topic_id, memory_id, revision FROM cairn_topic_sources WHERE ${exactScope}${selection}`)
    .all(...keys, ...(ids ? [JSON.stringify(ids)] : []))
    .filter(({ topic_id, memory_id, revision }) => {
      const row = current(visible, String(memory_id));
      if (denied?.sources.has(String(memory_id))) denied.topics.add(String(topic_id));
      return row?.revision !== revision;
    })
    .map(({ topic_id }) => topic_id));
}

/** Prepare all SQL evidence inside the scoped read snapshot.
 * @param {Connection} db @param {Scope} scope @param {ScopedVisibility} visible
 * @param {CardVisibility} [cardVisibility] @param {string[]} [ids] @param {boolean} [originalOnly] @param {RegroupMaskCache} [cache]
 * @param {{sources: Set<string>, topics: Set<string>}} [denied]
 */
export function prepareTopicCatalog(db, scope, visible, cardVisibility, ids, originalOnly = false, cache, denied) {
  const keys = scopeKey(scope);
  const hidden = hiddenTopicTitles(db, keys, visible, undefined, denied);
  const selection = ids ? " AND id IN (SELECT value FROM json_each(?))" : "";
  /** @type {Topic[]} */
  const topics = db.prepare(`SELECT id, level, title, parent_ids FROM cairn_topics WHERE ${exactScope}${selection}`)
    .all(...keys, ...(ids ? [JSON.stringify(ids)] : [])).map(({ id, level, title, parent_ids }) => ({
      id: String(id), level: level === "L1" ? "L1" : "L2",
      title: hidden.has(id) || title === null ? null : String(title), parentIds: decodeJson(parent_ids),
    }));
  return { topics, ...prepareTopicTitleProofs(db, scope, topics, cardVisibility, originalOnly, cache) };
}

/** @param {Connection} db @param {Scope} scope
 * @param {Array<{ id: string, title: string | null }>} topics @param {CardVisibility} [cardVisibility]
 * @param {boolean} [originalOnly] @param {RegroupMaskCache} [cache]
 */
function prepareTopicTitleProofs(db, scope, topics, cardVisibility, originalOnly = false, cache) {
  const keys = scopeKey(scope);
  const titled = topics.filter(({ title }) => title !== null);
  const legacy = !hasCardProvenance(db);
  const rawProofs = new Map(!legacy && titled.length ? db.prepare(`
    SELECT topic_id, card_sources FROM cairn_topic_title_card_provenance WHERE ${exactScope} AND retired = 0
      AND topic_id IN (SELECT value FROM json_each(?))`)
    .all(...keys, JSON.stringify(titled.map(({ id }) => id))).map(row => [String(row.topic_id), row.card_sources]) : []);
  /** @type {Map<string, TopicTitleCardSource[]>} */
  const proofs = new Map();
  const cardIds = new Set();
  for (const topic of titled) {
    try {
      const raw = legacy ? legacyTopicTitleCardSources() : rawProofs.get(topic.id);
      const proof = typeof raw === "string" && parseTitleCardSources(JSON.parse(raw));
      if (proof) {
        proofs.set(topic.id, proof);
        for (const { cardId } of proof) cardIds.add(cardId);
        continue;
      }
    } catch { /* Malformed provenance cannot certify a title. */ }
    topic.title = null;
  }
  const evidence = cardVisibility && cardIds.size ? (() => {
    const load = cardReader(db, scope, cardVisibility, originalOnly, cache);
    return db.prepare(`SELECT * FROM cairn_document_cards WHERE ${exactScope}
      AND id IN (SELECT value FROM json_each(?))`)
      .all(...keys, JSON.stringify([...cardIds])).map(load);
  })() : [];
  return {
    proofs,
    async verify() {
      const fileable = cardVisibility?.fileableBatch(cache);
      const hashes = new Map();
      for (const candidate of evidence) {
        if (candidate && await fileable?.(candidate.input, candidate.card)) {
          hashes.set(candidate.card.id, candidate.card.contentHash);
        }
      }
      for (const topic of titled) {
        const proof = proofs.get(topic.id);
        if (!proof?.every(({ cardId, contentHash }) => hashes.get(cardId) === contentHash)) {
          topic.title = null;
          proofs.delete(topic.id);
        }
      }
    },
  };
}

/** @param {Connection} db @param {Scope} scope @param {ScopedVisibility} visible @param {Set<string>} [protectedMembers] */
function membersByTopic(db, scope, visible, protectedMembers) {
  /** @type {Map<string, Member[]>} */
  const groups = new Map();
  const rows = db.prepare(`SELECT topic_id, memory_id, CAST(placed_at_us AS TEXT) AS time, revision
    FROM cairn_topic_memberships JOIN cairn_topic_outcomes USING (owner_id, namespace_key, memory_id)
    WHERE ${exactScope} ORDER BY placed_at_us DESC, memory_id DESC`).iterate(...scopeKey(scope));
  for (const { topic_id, memory_id, time, revision } of rows) {
    const id = String(memory_id);
    const topic = String(topic_id);
    if (current(visible, id)?.revision !== revision) {
      if (protectedMembers && current(memoryId => visible(memoryId, false), id)?.revision === revision) {
        protectedMembers.add(topic);
      }
      continue;
    }
    const member = { id, placedAtUs: BigInt(String(time)) };
    const group = groups.get(topic);
    if (group) group.push(member);
    else groups.set(topic, [member]);
  }
  return groups;
}

/** @param {Topic} topic @param {Topic[]} catalog @param {Map<string, Member[]>} groups @param {boolean} [hosted] */
function topicMembers(topic, catalog, groups, hosted = false) {
  if (topic.level === "L1") {
    const direct = groups.get(topic.id) ?? [];
    return hosted ? [...direct].sort(compareHostedTopicMembers) : direct;
  }
  /** @type {Map<string, Member>} */
  const distinct = new Map();
  for (const { id, parentIds } of catalog) {
    if (!parentIds.includes(topic.id)) continue;
    for (const member of groups.get(id) ?? []) {
      const prior = distinct.get(member.id);
      if (!prior || member.placedAtUs > prior.placedAtUs) distinct.set(member.id, member);
    }
  }
  return [...distinct.values()].sort(hosted ? compareHostedTopicMembers
    : (a, b) => compareSortKey(b.placedAtUs, a.placedAtUs) || compareUtf8(b.id, a.id));
}

/** @param {Connection} db @param {Scope} scope @param {string} id */
function retireSource(db, scope, id) {
  const keys = scopeKey(scope);
  db.prepare(`UPDATE cairn_topics SET revision = revision + 1,
    title = CASE WHEN id IN (
      SELECT topic_id FROM cairn_topic_sources WHERE ${exactScope} AND memory_id = ?
    ) THEN NULL ELSE title END
    WHERE ${exactScope} AND id IN (
      SELECT topic_id FROM cairn_topic_sources WHERE ${exactScope} AND memory_id = ? AND revision != 0
      UNION
      SELECT topic_id FROM cairn_topic_memberships WHERE ${exactScope} AND memory_id = ?
    )`).run(...keys, id, ...keys, ...keys, id, ...keys, id);
  return db.prepare(`UPDATE cairn_topic_sources SET revision = 0
    WHERE ${exactScope} AND memory_id = ? AND revision != 0`).run(...keys, id).changes;
}

/** @param {Connection} db @param {Scope} scope @param {Item[]} items */
function checkTopicParents(db, scope, items) {
  const keys = scopeKey(scope);
  const find = db.prepare(`SELECT level FROM cairn_topics WHERE ${exactScope} AND id = ?`);
  /** @param {string} id @param {Topic["level"]} level @param {"revision_conflict"} [code] */
  function assertParent(id, level, code) {
    const row = find.get(...keys, id);
    if (!row) throw new CoreError(code ?? "not_found");
    if (row.level !== level) throw new CoreError(code ?? "invalid_ref");
  }
  for (const item of items) {
    const code = "cardId" in item ? "revision_conflict" : undefined;
    for (const id of item.parentIds) assertParent(id, "L1", code);
    for (const id of item.newL1?.parentL2Ids ?? []) assertParent(id, "L2");
  }
}

/** @param {Connection} db @param {Scope} scope @param {Item[]} items
 * @param {TopicTitleSource[]} sources @param {TopicTitleCardSource[]} [cardSources] */
function createTopics(db, scope, items, sources, cardSources = []) {
  const keys = scopeKey(scope);
  const { newL1, newL2 } = coalesceNewTopics(items);
  /** @type {Map<string, Topic>} */
  const l1s = new Map();
  /** @type {Topic[]} */
  const createdTopics = [];
  if (newL1.size) {
    const findTitle = db.prepare(`SELECT 1 FROM cairn_topics WHERE ${exactScope} AND level = ? AND title_hash = ?`);
    const add = db.prepare("INSERT INTO cairn_topics VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)");
    const addSource = db.prepare("INSERT INTO cairn_topic_sources VALUES (?, ?, ?, ?, ?)");
    const ordered = db.prepare(`SELECT title, wire_order FROM cairn_topics WHERE ${exactScope} ORDER BY wire_order`);
    const shift = db.prepare(`UPDATE cairn_topics SET wire_order = wire_order + 1 WHERE ${exactScope} AND wire_order >= ?`);
    /** @param {Topic["level"]} level @param {string} key @param {string} title @param {string[]} parentIds @returns {Topic} */
    function insert(level, key, title, parentIds) {
      const titleHash = sha256(key);
      if (findTitle.get(...keys, level, titleHash)) throw new CoreError("moc_title_conflict");
      const id = randomUUID();
      const rows = ordered.all(...keys);
      const following = rows.find(row => typeof row.title === "string" && compareUtf8(titleKey(row.title), key) > 0);
      const order = following?.wire_order ?? Number(rows.at(-1)?.wire_order ?? 0) + 1;
      shift.run(...keys, order);
      add.run(...keys, id, level, title, titleHash, order, JSON.stringify(parentIds));
      for (const { memoryId, revision } of sources) addSource.run(...keys, id, memoryId, revision);
      writeCardProvenance(db, scope, id, cardSources);
      const topic = { id, level, title, parentIds };
      createdTopics.push(topic);
      return topic;
    }
    const l2s = new Map([...newL2].map(([key, { title }]) => [key, insert("L2", key, title, [])]));
    for (const [key, { title, parentL2Ids, newParentKeys }] of newL1) {
      const parentIds = [...parentL2Ids, ...[...newParentKeys].map(parent => /** @type {Topic} */ (l2s.get(parent)).id)];
      l1s.set(key, insert("L1", key, title, parentIds));
    }
  }
  return {
    createdTopics,
    /** @param {Pick<Item, "parentIds" | "newL1">} item */
    topicIds({ parentIds, newL1 }) {
      return newL1 ? [...parentIds, /** @type {Topic} */ (l1s.get(titleKey(newL1.title))).id] : parentIds;
    },
  };
}

/** @param {Connection} db @param {Scope} scope @param {Topic[]} createdTopics
 * @param {Set<string>} affected @param {Set<string>} [retiredTitles] */
function bumpTopics(db, scope, createdTopics, affected, retiredTitles = new Set()) {
  const keys = scopeKey(scope);
  const created = new Set(createdTopics.map(({ id }) => id));
  for (const { parentIds } of createdTopics) for (const id of parentIds) affected.add(id);
  if (!affected.size) return;
  const bump = db.prepare(`UPDATE cairn_topics SET revision = revision + 1, title = CASE WHEN ? THEN NULL ELSE title END
    WHERE ${exactScope} AND id = ?`);
  for (const id of affected) if (!created.has(id)) bump.run(Number(retiredTitles.has(id)), ...keys, id);
}


/** @param {Topic[]} catalog @param {ReadonlyMap<string, number>} counts @param {boolean} keepStoredEdges
 * @returns {NonNullable<TopicRegroupSnapshot['modeBasis']>} */
function regroupModeBasis(catalog, counts, keepStoredEdges) {
  const ordered = [...catalog].sort((a, b) => compareUtf8(a.id, b.id));
  const islands = ordered.filter(({ level }) => level === "L2").map(({ id, title }) => ({ id, named: title !== null }));
  const islandIds = new Set(islands.map(({ id }) => id));
  return {
    islands,
    topics: ordered.filter(({ level }) => level === "L1").map(({ id, title, parentIds }) =>
      ({ id, named: title !== null, parentIds: parentIds.filter(parent => keepStoredEdges || islandIds.has(parent)).sort(compareUtf8),
        members: counts.get(id) ?? 0 })),
  };
}

/** @param {TopicRegroupSnapshot} snapshot
 * @param {import("@cairn-ink/core/ports").BoundTopicRegroupProposal} proposal @param {() => string} newId
 * @param {Set<string>} protectedIslands @param {Set<string>} protectedMembers
 * @param {() => ReadonlyMap<string, string>} islandKeys
 */
function regroupWritePlan(snapshot, proposal, newId, protectedIslands, protectedMembers, islandKeys) {
  const plan = planTopicRegroup(snapshot, proposal, newId);
  if (!protectedIslands.size && !protectedMembers.size) return plan;

  const storedKeys = islandKeys();
  const hiddenKeys = new Set([...protectedIslands].map(id => storedKeys.get(id)));
  if (plan.titles.some(({ title }) => hiddenKeys.has(sha256(titleKey(title))))) throw new CoreError("moc_title_conflict");
  const previous = new Map(snapshot.topics.map(({ id, parentIds }) => [id, parentIds]));
  const droppedTitles = new Set(protectedIslands);
  // Keep the incoming and outgoing edges of protected islands and the edges of masked members.
  let assignments = plan.assignments.filter(({ id, parentIds }) => !protectedMembers.has(id) &&
    !parentIds.some(parent => protectedIslands.has(parent)) && !previous.get(id)?.some(parent => protectedIslands.has(parent)));
  while (true) {
    const changed = new Map(assignments.map(({ id, parentIds }) => [id, parentIds]));
    const occupied = new Set(snapshot.topics.flatMap(({ id, parentIds }) => changed.get(id) ?? parentIds));
    const deleted = plan.deleted.filter(id => !protectedIslands.has(id) && !occupied.has(id));
    const titles = plan.titles.filter(({ id }) => !droppedTitles.has(id) && occupied.has(id));
    const creates = titles.filter(({ create }) => create);
    const freeSlots = Math.max(0, MAX_ISLANDS - storedKeys.size + deleted.length);
    const blocked = creates.slice(freeSlots);
    if (!blocked.length) {
      return { titles, assignments, deleted, counts: {
        topicsChanged: assignments.length, islandsCreated: creates.length,
        islandsRenamed: titles.length - creates.length, islandsDeleted: deleted.length,
      } };
    }

    // Restored edges can keep more islands and use more slots.
    const blockedCreates = new Set(blocked.filter(({ create }) => create).map(({ id }) => id));
    for (const { id } of blocked) droppedTitles.add(id);
    assignments = assignments.filter(({ parentIds }) => parentIds.every(parent => !blockedCreates.has(parent)));
  }
}

/** @type {typeof import("./topics.d.mts").createTopicStore} */
export function createTopicStore(port, index, visibility, now, options, legacyFiling, cardVisibility) {
  const { topicRetryAfterMs = 3_600_000, topicMaxAttempts = 3 } = options;
  const access = placementPort(port);
  const maskMisses = new WeakSet();
  /** @type {WeakSet<TopicRegroupSnapshot>} */
  const markedSnapshots = new WeakSet();
  const regroupMasks = createRegroupMaskReads(() => {
    const error = new CoreError("topic_index_moved");
    maskMisses.add(error);
    throw error;
  }, error => !!error && typeof error === "object" && maskMisses.has(error));

  /** @template T @param {Tx} tx @param {Scope} scope
   * @param {(db: Connection, scope: Scope, maskedRead: import("./masked-read.mjs").MaskRead) => T} project
   * @param {RegroupMaskCache} [cache] */
  function readPlacement(tx, scope, project, cache) {
    return readMaskedProjection(maskedRead => access(tx, scope, {}, (db, scope) => project(db, scope, maskedRead)), cache);
  }

  /** @param {Tx} tx @param {Scope} callerScope */
  async function regroupSnapshot(tx, callerScope) {
    if (!tx.readOnly) {
      const prepared = regroupMasks.projection(tx);
      if (prepared?.scope.owner === callerScope.owner && prepared.scope.namespace === callerScope.namespace &&
          await access(tx, callerScope, {}, db => regroupStorageVersion(db) === prepared.version)) {
        return prepared.projection;
      }
    }
    const cache = regroupMasks.forTransaction(tx);
    const snapshot = await readPlacement(tx, callerScope, (db, scope, maskedRead) => {
      const hasMaskedFacts = hasOwnerMaskedFacts(db, scope.owner);
      const receiptText = hasMaskedFacts ? cache.receiptText : undefined;
      const cardCache = receiptText === cache.receiptText ? cache : { ...cache, receiptText };
      const visible = visibility(db, scope, undefined, { maskedRead, reuseOriginal: hasMaskedFacts, regroupText: receiptText });
      /** @type {Map<string, TopicTitleSource[]>} */
      const sources = new Map();
      for (const { topic_id, memory_id, revision } of db.prepare(
        `SELECT topic_id, memory_id, revision FROM cairn_topic_sources WHERE ${exactScope}`
      ).all(...scopeKey(scope))) {
        const id = String(topic_id);
        const list = sources.get(id) ?? [];
        list.push({ memoryId: String(memory_id), revision: Number(revision) });
        sources.set(id, list);
      }
      /** @type {Set<string>} */
      const protectedMembers = new Set();
      const groups = membersByTopic(db, scope, visible, hasMaskedFacts ? protectedMembers : undefined);
      const catalog = prepareTopicCatalog(db, scope, visible, cardVisibility, undefined, false, cardCache);
      /** @type {ScopedVisibility} */
      const originalVisible = id => visible(id, false);
      const original = hasMaskedFacts ? prepareTopicCatalog(db, scope, originalVisible, cardVisibility, undefined, true, cardCache) : undefined;
      const originalGroups = hasMaskedFacts ? membersByTopic(db, scope, originalVisible) : undefined;
      return { indexRevision: index.start(db, tx), catalog, sources, protectedMembers, original, hasMaskedFacts,
        counts: new Map([...groups].map(([id, members]) => [id, members.length])),
        originalCounts: originalGroups && new Map([...originalGroups].map(([id, members]) => [id, members.length])),
        cards: cardVisibility ? cardTopicMembers(db, scope, cardVisibility, false, cardCache) : [],
        originalCards: hasMaskedFacts && cardVisibility ? cardTopicMembers(db, scope, cardVisibility, true, cardCache) : [] };
    }, cache);
    const { indexRevision, catalog: delivered, sources, protectedMembers, counts, cards, hasMaskedFacts,
      original: originalCatalog, originalCounts, originalCards } = snapshot;
    await delivered.verify();
    await originalCatalog?.verify();
    const catalog = delivered.topics;
    const original = originalCatalog?.topics;
    const frozenIslands = new Set();
    if (original) {
      const titles = new Map(original.map(({ id, title }) => [id, title]));
      for (const { level, id, title } of catalog) {
        if (level === "L2" && title === null && titles.get(id) != null) frozenIslands.add(id);
      }
    }
    if (cardVisibility) {
      const groups = await visibleCardTopicMembers(cards, cardVisibility, protectedMembers, cache);
      for (const [id, members] of groups) counts.set(id, (counts.get(id) ?? 0) + members.length);
      if (originalCounts) {
        const originalGroups = await visibleCardTopicMembers(originalCards, cardVisibility);
        for (const [id, members] of originalGroups) originalCounts.set(id, (originalCounts.get(id) ?? 0) + members.length);
      }
    }

    if (frozenIslands.size || protectedMembers.size) {
      const islandIds = new Set(catalog.filter(({ level }) => level === "L2").map(({ id }) => id));
      let frozenCount;
      // Follow stored edges in both directions until no new island is frozen.
      do {
        frozenCount = frozenIslands.size;
        for (const { id, level, parentIds } of catalog) {
          if (level !== "L1" || (!protectedMembers.has(id) && !parentIds.some(parent => frozenIslands.has(parent)))) continue;
          protectedMembers.add(id);
          for (const parent of parentIds) if (islandIds.has(parent)) frozenIslands.add(parent);
        }
      } while (frozenIslands.size !== frozenCount);
    }
    const visible = catalog.filter(({ id }) => !frozenIslands.has(id) && !protectedMembers.has(id));
    let modeBasis;
    if (original && originalCounts) {
      const originalBasis = regroupModeBasis(original, originalCounts, true);
      if (JSON.stringify(originalBasis) !== JSON.stringify(regroupModeBasis(visible, counts, false))) modeBasis = originalBasis;
    }
    const projection = { snapshot: topicRegroupSnapshot(indexRevision, visible, counts, sources, delivered.proofs, modeBasis),
      protectedIslands: frozenIslands, protectedMembers };
    if (hasMaskedFacts) {
      markedSnapshots.add(projection.snapshot);
      const version = regroupReadVersion(tx);
      if (version) regroupMasks.saveProjection(tx, { version, projection,
        scope: { owner: tx.owner, namespace: callerScope.namespace } });
    }
    return projection;
  }

  /**
   * @overload
   * @param {Tx} tx @param {Scope} callerScope @param {string} topicId @param {HostedTopicPage} query
   * @returns {Promise<HostedTopicMemberPage>}
   */
  /**
   * @overload
   * @param {Tx} tx @param {Scope} callerScope @param {string} topicId
   * @param {TopicPage & {projection?: "hosted"}} query @returns {Promise<TopicMemberPage>}
   */
  /** @param {Tx} tx @param {Scope} callerScope @param {string} topicId
   * @param {TopicPage & {projection?: "hosted"}} query */
  async function members(tx, callerScope, topicId, query) {
    const snapshot = await readPlacement(tx, callerScope, (db, scope, maskedRead) => {
      const hosted = query.projection === "hosted";
      if (hosted) {
        if (scope.namespace !== null) throw new CoreError("capability_unavailable");
        if (!validHostedTopicId(topicId) || !db.prepare(`SELECT 1 FROM cairn_topics WHERE ${exactScope} AND id = ?`)
          .get(...scopeKey(scope), topicId)) throw new CoreError("not_found");
      }
      const revision = index.start(db, tx);
      const seek = hosted ? hostedTopicMemberPage(query, scope, topicId, revision) : null;
      const visible = visibility(db, scope, undefined, { maskedRead });
      const catalog = prepareTopicCatalog(db, scope, visible, cardVisibility);
      const topic = catalog.topics.find(({ id }) => id === topicId);
      const memories = topic ? topicMembers(topic, catalog.topics, membersByTopic(db, scope, visible), hosted) : [];
      const cards = topic && cardVisibility && (!hosted || (!memories.length && topic.title !== null))
        ? cardTopicMembers(db, scope, cardVisibility) : undefined;
      return { catalog, topic, memories, cards, seek, scope, revision };
    });
    const { catalog, topic, memories, cards, seek, scope, revision } = snapshot;
    await catalog.verify();
    const cardMembers = cards && topic && cardVisibility
      ? topicMembers(topic, catalog.topics, await visibleCardTopicMembers(cards, cardVisibility)) : [];
    const header = topic && { id: topic.id, level: topic.level, title: memories.length || cardMembers.length ? topic.title : null };
    if (seek) {
      if (!header) throw new CoreError("internal_error");
      const { items, nextCursor } = seek.seek(memories);
      return { topic: header, items: items.map(member => ({ kind: /** @type {const} */ ("memory"), ...member })), nextCursor };
    }
    const members = [...memories.map(member => ({ kind: /** @type {const} */ ("memory"), ...member })),
      ...cardMembers.map(member => ({ kind: /** @type {const} */ ("card"), ...member }))];
    if (cardMembers.length) members.sort((a, b) => compareSortKey(b.placedAtUs, a.placedAtUs) ||
      compareUtf8(b.id, a.id) || compareUtf8(b.kind, a.kind));
    return { ...topicPage(members, query, scope, "members", topicId, revision), ...(header && { topic: header }) };
  }

  /** @param {Tx} tx @param {Scope} callerScope @param {TopicPage} query */
  async function catalog(tx, callerScope, query) {
    const marker = { ownerMarked: false };
    const { indexRevision, catalog, scope } = await readPlacement(tx, callerScope, (db, scope, maskedRead) => {
      const deniedSources = new Set();
      const visible = visibility(db, scope, undefined, { maskedRead, deniedSources, marker });
      const denied = new Set();
      const catalog = prepareTopicCatalog(db, scope, visible, cardVisibility, undefined, false, undefined,
        { sources: deniedSources, topics: denied });
      if (denied.size) {
        catalog.topics = catalog.topics.filter(topic => !denied.has(topic.id));
        for (const topic of catalog.topics) topic.parentIds = topic.parentIds.filter(id => !denied.has(id));
      }
      return { indexRevision: index.start(db, tx), catalog, scope };
    });
    await catalog.verify();
    const result = topicPage(catalog.topics.sort(compareCatalogTopics), query, scope, "catalog", null, indexRevision);
    const snapshot = { ...result, exhausted: result.nextCursor === null, indexRevision };
    if (marker.ownerMarked) Object.defineProperty(snapshot, "ownerMarked", { value: true });
    return snapshot;
  }

  return {
    memoryCounts(tx, callerScope) {
      return readPlacement(tx, callerScope, (db, scope, maskedRead) => {
        if (scope.namespace !== null) throw new CoreError("capability_unavailable");
        const visible = visibility(db, scope, undefined, { maskedRead });
        const rows = db.prepare(`SELECT m.id, ${pendingOutcome} AS pending, f.code, f.attempts, f.failed_at_ms
          FROM cairn_memories m
          LEFT JOIN cairn_topic_outcomes o ON ${currentOutcome}
          LEFT JOIN cairn_topic_failures f ON ${currentFailure}
          WHERE ${currentPersonalMemory}`).iterate(...scopeKey(scope));
        let memoryCount = 0;
        let pending = 0;
        for (const row of rows) {
          if (!current(visible, String(row.id))) continue;
          memoryCount++;
          if (row.pending && (readMemoryRetry(row).failure?.attempts ?? 0) < topicMaxAttempts) pending++;
        }
        return { memoryCount, pending };
      });
    },

    unfiled(tx, callerScope, { cursor, limit }) {
      return readPlacement(tx, callerScope, (db, scope, maskedRead) => {
        if (scope.namespace !== null) throw new CoreError("capability_unavailable");
        const position = readUnfiledCursor(scope.owner, cursor, limit);
        const revision = index.start(db, tx);
        if (position && position.revision !== revision) throw new CoreError("cursor_stale");
        const visible = visibility(db, scope, undefined, { maskedRead });
        const rows = db.prepare(`SELECT m.id, m.revision, m.created_at_ms
          FROM cairn_memories m JOIN cairn_topic_outcomes o ON ${currentOutcome}
          WHERE ${currentPersonalMemory} AND NOT EXISTS (
            SELECT 1 FROM cairn_topic_memberships mt JOIN cairn_topics t
              ON (t.owner_id, t.namespace_key, t.id) = (mt.owner_id, mt.namespace_key, mt.topic_id)
            WHERE (mt.owner_id, mt.namespace_key, mt.memory_id) = (o.owner_id, o.namespace_key, o.memory_id)
              AND t.level = 'L1'
          )`).all(...scopeKey(scope)).flatMap(({ id, revision, created_at_ms }) =>
          current(visible, String(id)) ? [{ id: String(id), revision: Number(revision),
            createdAtUs: BigInt(String(created_at_ms)) * 1000n }] : []);
        const digest = sha256(unfiledDigestInput(rows));
        const page = rows.filter(row => !position || compareUnfiled(row, position) > 0).sort(compareUnfiled);
        return unfiledPage(scope.owner, revision, digest, rows.length, page, limit, position);
      });
    },

    pending(tx, callerScope, { limit, includeOfferState }) {
      return readPlacement(tx, callerScope, (db, scope, maskedRead) => {
        validateLimit(limit, placementBatchLimit);
        const keys = scopeKey(scope);
        const visible = visibility(db, scope, undefined, { maskedRead });
        const pending = db.prepare(`SELECT m.id, m.revision, o.revision AS outcome_revision, f.code, f.attempts, f.failed_at_ms
          FROM cairn_memories m LEFT JOIN cairn_topic_outcomes o ON ${currentOutcome}
          LEFT JOIN cairn_topic_failures f ON ${currentFailure}
          WHERE ${currentPersonalMemory} AND ${pendingOutcome}
          ORDER BY m.created_at_ms, m.id`).iterate(...keys);
        const result = [];
        let nowMs;
        for (const row of pending) {
          const memoryId = String(row.id);
          if (!visible(memoryId)) continue;
          const { failure, reoffers } = readMemoryRetry(row);
          if (failure && (!isErrorCode(failure.code) || !TOPIC_RETRYABLE_CODES.includes(failure.code) ||
              failure.attempts >= topicMaxAttempts || (nowMs ??= now()) - failure.failedAtMs < topicRetryAfterMs)) continue;
          result.push({ memoryId, revision: Number(row.revision),
            ...(includeOfferState && { offerState: row.outcome_revision === null ? null : reoffers }),
          });
          if (result.length === limit) break;
        }
        return result;
      });
    },

    catalog,

    async regroupSnapshot(tx, scope) {
      const projection = await regroupSnapshot(tx, scope);
      // The caller may change the returned snapshot. Keep the stored proof private.
      return regroupMasks.projection(tx)?.projection === projection ? structuredClone(projection.snapshot) : projection.snapshot;
    },

    async prepareRegroupMasks(tx, callerScope, snapshot) {
      return access(tx, callerScope, {}, (_db, scope) => {
        const preparation = regroupMasks.prepare(scope.owner);
        return markedSnapshots.has(snapshot) ? { ...preparation, readOptions: regroupReadOptions } : preparation;
      });
    },

    async applyRegroup(tx, callerScope, indexRevision, callerProposal) {
      const scope = { owner: callerScope.owner, namespace: callerScope.namespace };
      const proposal = structuredClone(callerProposal);
      if (!Number.isSafeInteger(indexRevision) || indexRevision < 0) invalidInput();
      const fence = await access(tx, scope, write, db => {
        if (index.start(db, tx) !== indexRevision) throw new CoreError("topic_index_moved");
        return writeFence(db);
      });
      const { snapshot, protectedIslands, protectedMembers } = await regroupSnapshot(tx, scope);
      return access(tx, scope, write, db => {
        if (writeFence(db) !== fence) throw new CoreError("topic_index_moved");
        const keys = scopeKey(scope);
        /** @type {Map<string, string> | undefined} */
        let storedKeys;
        const islandKeys = () => storedKeys ??= new Map(
          db.prepare(`SELECT id, title_hash FROM cairn_topics WHERE ${exactScope} AND level = 'L2'`)
            .all(...keys).map(({ id, title_hash }) => [String(id), String(title_hash)]));
        const { titles, assignments, deleted, counts } =
          regroupWritePlan(snapshot, proposal, randomUUID, protectedIslands, protectedMembers, islandKeys);
        if (!titles.length && !assignments.length && !deleted.length) return counts;
        const protectedRows = new Set([...protectedIslands, ...protectedMembers]);
        const replaced = new Set([...deleted, ...titles.map(({ id }) => id)]);
        const names = new Set([...islandKeys()].filter(([id]) => !replaced.has(id)).map(([, key]) => key));
        const named = titles.map(change => {
          const hash = sha256(titleKey(change.title));
          if (names.has(hash)) throw new CoreError("moc_title_conflict");
          names.add(hash);
          return { ...change, hash };
        });

        const remove = db.prepare(`DELETE FROM cairn_topics WHERE ${exactScope} AND id = ?`);
        for (const id of deleted) remove.run(...keys, id);
        // Release the renames' old unique keys together, including title swaps.
        const release = db.prepare(`UPDATE cairn_topics SET title_hash = ? WHERE ${exactScope} AND id = ?`);
        for (const { id, create } of named) if (!create) release.run('regroup:' + id, ...keys, id);

        const add = db.prepare("INSERT INTO cairn_topics VALUES (?, ?, ?, 'L2', ?, ?, 1, ?, '[]')");
        const rename = db.prepare(`UPDATE cairn_topics SET title = ?, title_hash = ?, wire_order = ?
          WHERE ${exactScope} AND id = ?`);
        const removeSources = db.prepare(`DELETE FROM cairn_topic_sources WHERE ${exactScope} AND topic_id = ?`);
        const addSource = db.prepare("INSERT INTO cairn_topic_sources VALUES (?, ?, ?, ?, ?)");
        const ordered = db.prepare(`SELECT id, title, wire_order FROM cairn_topics WHERE ${exactScope} AND id <> ?
          ORDER BY wire_order`);
        const shift = db.prepare(`UPDATE cairn_topics SET wire_order = wire_order + 1
          WHERE ${exactScope} AND id <> ? AND wire_order >= ?`);
        const affected = new Set();
        for (const { id, title, hash, sources, cardSources, create } of named) {
          const rows = ordered.all(...keys, id);
          const key = titleKey(title);
          const following = rows.find(row => typeof row.title === "string" && compareUtf8(titleKey(row.title), key) > 0);
          const shiftsProtected = following && rows.some(row =>
            protectedRows.has(String(row.id)) && Number(row.wire_order) >= Number(following.wire_order));
          const order = following && !shiftsProtected ? following.wire_order : Number(rows.at(-1)?.wire_order ?? 0) + 1;
          shift.run(...keys, id, order);
          if (create) {
            add.run(...keys, id, title, hash, order);
          } else {
            rename.run(title, hash, order, ...keys, id);
            removeSources.run(...keys, id);
            affected.add(id);
          }
          writeCardProvenance(db, scope, id, cardSources);
          for (const { memoryId, revision } of sources) addSource.run(...keys, id, memoryId, revision);
        }

        const replace = db.prepare(`UPDATE cairn_topics SET parent_ids = ? WHERE ${exactScope} AND id = ?`);
        const previous = new Map(snapshot.topics.map(topic => [topic.id, topic.parentIds]));
        const created = new Set(named.filter(({ create }) => create).map(({ id }) => id));
        for (const { id, parentIds } of assignments) {
          replace.run(JSON.stringify(parentIds), ...keys, id);
          affected.add(id);
          const before = previous.get(id) ?? [];
          for (const parent of before) if (!parentIds.includes(parent)) affected.add(parent);
          for (const parent of parentIds) if (!created.has(parent) && !before.includes(parent)) affected.add(parent);
        }
        bumpTopics(db, scope, [], affected);
        index.markDirty(db, tx);
        return counts;
      });
    },

    applyPlacement(tx, callerScope, basedOn, proposal) {
      return access(tx, callerScope, write, (db, scope) => {
        const { guards, items, indexRevision } = placementInput(basedOn, proposal);
        const keys = scopeKey(scope);
        const visible = visibility(db, scope, undefined, { maskedRead: false });
        if (indexRevision !== index.start(db, tx)) throw new CoreError("topic_index_moved");
        if (guards.some(({ memoryId, revision }) => current(visible, memoryId)?.revision !== revision)) {
          throw new CoreError("revision_conflict");
        }

        const outcome = memoryOutcomeRevision(db);
        const retry = memoryRetryRows(db);
        const prior = new Map(guards.map(({ memoryId, revision }) => [memoryId, {
          revision, sameRevision: outcome.get(...keys, memoryId)?.revision === revision,
          retry: readMemoryRetry(retry.read.get(...keys, memoryId, revision)),
        }]));
        const stale = new Set(guards.filter(({ memoryId, offerState }) => {
          const before = prior.get(memoryId);
          return offerState !== undefined && (before?.sameRevision ? before.retry.reoffers : null) !== offerState;
        }).map(({ memoryId }) => memoryId));
        if (stale.size === items.length) throw new CoreError("revision_conflict");
        const fresh = items.filter(({ memoryId }) => !stale.has(memoryId));
        checkTopicParents(db, scope, fresh);
        const affected = new Set();
        const retiredTitles = new Set();
        const memberships = db.prepare(`SELECT topic_id, CAST(placed_at_us AS TEXT) AS time FROM cairn_topic_memberships
          WHERE ${exactScope} AND memory_id = ?`);
        const sources = db.prepare(`SELECT topic_id FROM cairn_topic_sources WHERE ${exactScope} AND memory_id = ?`);
        const retireSources = db.prepare(`UPDATE cairn_topic_sources SET revision = 0
          WHERE ${exactScope} AND memory_id = ? AND revision = ?`);
        const plans = new Map(fresh.map(({ memoryId, parentIds, newL1 }) => {
          const { revision, sameRevision } = /** @type {NonNullable<ReturnType<typeof prior.get>>} */ (prior.get(memoryId));
          const previous = new Map(sameRevision ? memberships.all(...keys, memoryId)
            .map(({ topic_id, time }) => [String(topic_id), BigInt(String(time))]) : []);
          const filingChanged = legacyFiling && (previous.size > 0) !== (parentIds.length > 0 || !!newL1);
          if (filingChanged) {
            for (const { topic_id } of sources.all(...keys, memoryId)) {
              const id = String(topic_id);
              retiredTitles.add(id);
              affected.add(id);
            }
            // This placement owns the single topic advance. Retire the old bindings
            // before writing the Memory revision so its trigger cannot count them again.
            retireSources.run(...keys, memoryId, revision);
          }
          return [memoryId, { revision: revision + Number(filingChanged), sameRevision, previous, filingChanged }];
        }));
        const titleSources = guards.filter(({ memoryId }) => !stale.has(memoryId))
          .map(({ memoryId, revision }) => ({ memoryId, revision: plans.get(memoryId)?.revision ?? revision }));
        const { createdTopics, topicIds } = createTopics(db, scope, fresh, titleSources);
        const placed = fresh.map(item => ({ memoryId: item.memoryId, topicIds: topicIds(item) }));

        const putOutcome = db.prepare(`INSERT INTO cairn_topic_outcomes VALUES (?, ?, ?, ?)
          ON CONFLICT (owner_id, namespace_key, memory_id) DO UPDATE SET revision = excluded.revision`);
        const remove = db.prepare(`DELETE FROM cairn_topic_memberships WHERE ${exactScope} AND memory_id = ?`);
        const add = db.prepare("INSERT INTO cairn_topic_memberships VALUES (?, ?, ?, ?, ?)");
        const advanceMemory = db.prepare(`UPDATE cairn_memories SET revision = ?, updated_at_us = ?
          WHERE ${exactScope} AND id = ?`);
        const invalidateConflicts = db.prepare(`DELETE FROM cairn_conflicts
          WHERE ${exactScope} AND (left_id = ? OR right_id = ?)`);
        let changed = createdTopics.length > 0;
        let placedAtUs;
        for (const { memoryId, topicIds } of placed) {
          const { revision, sameRevision, previous, filingChanged } =
            /** @type {NonNullable<ReturnType<typeof plans.get>>} */ (plans.get(memoryId));
          const offeredRevision = revision - Number(filingChanged);
          const { retry: before } = /** @type {NonNullable<ReturnType<typeof prior.get>>} */ (prior.get(memoryId));
          const reoffers = topicIds.length ? 0 : sameRevision ? Math.max(0, before.reoffers - 1) : REOFFERS;
          if (reoffers !== before.reoffers) {
            writeMemoryRetry(retry, keys, memoryId, offeredRevision, reoffers, before.failure);
          }
          if (sameRevision && previous.size === topicIds.length && topicIds.every(id => previous.has(id))) continue;
          putOutcome.run(...keys, memoryId, revision);
          remove.run(...keys, memoryId);
          for (const id of topicIds) {
            add.run(...keys, memoryId, id, previous.get(id) ?? (placedAtUs ??= writeTime(now()).updatedAtUs));
          }
          for (const id of previous.keys()) if (!topicIds.includes(id)) affected.add(id);
          for (const id of topicIds) if (!previous.has(id)) affected.add(id);
          if (filingChanged) {
            advanceMemory.run(revision, placedAtUs ??= writeTime(now()).updatedAtUs, ...keys, memoryId);
            invalidateConflicts.run(...keys, memoryId, memoryId);
          }
          if (topicIds.length || previous.size) changed = true;
        }
        bumpTopics(db, scope, createdTopics, affected, retiredTitles);
        if (changed) index.markDirty(db, tx);
        return { placed, createdTopics,
          ...(stale.size && { stale: [...stale].map(memoryId => ({ memoryId, code: /** @type {const} */ ("revision_conflict") })) }) };
      });
    },

    markFailed(tx, callerScope, memoryIds, code, observed) {
      return access(tx, callerScope, write, (db, scope) => {
        if (!isErrorCode(code)) invalidInput();
        const ids = placementArray(memoryIds, Number.MAX_SAFE_INTEGER, false);
        if (ids.some(id => typeof id !== "string" || !id)) invalidInput();
        const unique = [...new Set(ids)];
        const guards = observed && new Map(placementMemoryGuards(observed, unique).map(guard => [guard.memoryId, guard]));
        const keys = scopeKey(scope);
        const visible = visibility(db, scope, undefined, { maskedRead: false });
        const retry = memoryRetryRows(db);
        const outcome = guards && memoryOutcomeRevision(db);
        let failedAtMs;
        for (const id of unique) {
          const row = current(visible, id);
          if (!row) continue;
          const { reoffers, failure } = readMemoryRetry(retry.read.get(...keys, id, row.revision));
          const guard = guards?.get(id);
          if (guard && (guard.revision !== row.revision || (guard.offerState !== undefined &&
              (outcome?.get(...keys, id)?.revision === row.revision ? reoffers : null) !== guard.offerState))) continue;
          writeMemoryRetry(retry, keys, id, row.revision, reoffers, {
            code, attempts: (failure?.attempts ?? 0) + 1, failedAtMs: failedAtMs ??= now(),
          });
        }
      });
    },

    async list(tx, callerScope, query) {
      const { catalog, groups, cards, scope, revision, level, seek } = await readPlacement(tx, callerScope, (db, scope, maskedRead) => {
        const { level, projection } = query;
        if (projection === "hosted" && scope.namespace !== null) throw new CoreError("capability_unavailable");
        if (level !== undefined && level !== "L1" && level !== "L2") invalidInput();
        const visible = visibility(db, scope, undefined, { maskedRead });
        const seek = projection === "hosted" ? hostedTopicListPage(query, scope, level ?? null, index.start(db, tx)) : null;
        return { catalog: prepareTopicCatalog(db, scope, visible, cardVisibility), groups: membersByTopic(db, scope, visible),
          cards: !seek && cardVisibility ? cardTopicMembers(db, scope, cardVisibility) : undefined,
          scope, revision: index.start(db, tx), level, seek };
      });
      await catalog.verify();
      const cardGroups = cards && cardVisibility && await visibleCardTopicMembers(cards, cardVisibility);
      const rows = catalog.topics.filter(topic => !level || topic.level === level).flatMap(topic => {
        const members = topicMembers(topic, catalog.topics, groups, seek !== null);
        const cardCount = cardGroups && topicMembers(topic, catalog.topics, cardGroups).length;
        if (seek) topic.parentIds.sort(compareHostedTopicIds);
        return members.length || cardCount ? [{ ...topic, memberCount: members.length,
          newestMemberIds: members.slice(0, 3).map(({ id }) => id), ...(cardCount !== undefined && { cardCount }) }] : [];
      });
      return seek ? seek.seek(rows.sort(compareHostedTopics))
        : topicPage(rows.sort(compareCatalogTopics), query, scope, "list", level ?? null, revision);
    },

    members,

    forMemory(tx, callerScope, memoryId) {
      return readPlacement(tx, callerScope, (db, scope, maskedRead) => topicMembershipReader(db, scope, visibility(db, scope, undefined, { maskedRead }))(memoryId) ?? []);
    },

    async forMemories(tx, callerScope, memoryIds) {
      const { annotations, catalog } = await readPlacement(tx, callerScope, (db, scope, maskedRead) => {
        const ids = placementArray(memoryIds, 100);
        validateLimit(ids.length);
        if (ids.some(id => typeof id !== "string")) invalidInput();
        const visible = visibility(db, scope, undefined, { maskedRead });
        const memberships = topicMembershipReader(db, scope, visible);
        const annotations = [...new Set(ids)].flatMap(memoryId => {
          const topicIds = memberships(memoryId);
          return topicIds === null ? [] : [{ memoryId, topicIds }];
        });
        const topicIds = [...new Set(annotations.flatMap(row => row.topicIds))];
        return { annotations, catalog: prepareTopicCatalog(db, scope, visible, cardVisibility, topicIds) };
      });
      await catalog.verify();
      const titles = new Map(catalog.topics.filter(topic => topic.level === "L1")
        .map(({ id, title }) => [id, { id, title }]));
      return annotations.map(({ memoryId, topicIds }) =>
        ({ memoryId, topics: topicIds.flatMap(id => titles.get(id) ?? []) }));
    },

    dropMemory(tx, callerScope, memoryId) {
      return access(tx, callerScope, write, (db, scope) => {
        const retired = retireSource(db, scope, memoryId);
        const dropped = Number(db.prepare(`DELETE FROM cairn_topic_memberships WHERE ${exactScope} AND memory_id = ?`)
          .run(...scopeKey(scope), memoryId).changes);
        if (dropped || retired) index.markDirty(db, tx);
        return { dropped };
      });
    },

    pendingCards(tx, callerScope, { limit }) {
      return access(tx, callerScope, {}, (_db, scope) => {
        scopeKey(scope);
        validateLimit(limit, placementBatchLimit);
        return [];
      });
    },
    forCard(tx, callerScope) {
      return access(tx, callerScope, {}, (_db, scope) => {
        scopeKey(scope);
        return [];
      });
    },
    applyCardPlacement(tx, callerScope) {
      return access(tx, callerScope, write, unavailableCardPlacement);
    },
    markCardsFailed(tx, callerScope) {
      return access(tx, callerScope, write, unavailableCardPlacement);
    },
    dropCard(tx, callerScope) {
      return access(tx, callerScope, write, unavailableCardPlacement);
    },
    ...(cardVisibility && createTopicCardPlacement(port, index, cardVisibility, now, options, {
      catalog: (db, scope, maskedRead) => prepareTopicCatalog(db, scope, visibility(db, scope, undefined, { maskedRead }), cardVisibility),
      titleSourceReader(db, scope, maskedRead) {
        const visible = visibility(db, scope, undefined, { maskedRead });
        return links => cardTitleSources(links, visible);
      },
      create(db, scope, items, cards, contributors) {
        /** @type {Map<string, {memoryId: string, revision: number}>} */
        const sources = new Map();
        if (items.some(({ newL1 }) => newL1)) {
          const visible = visibility(db, scope, undefined, { maskedRead: false });
          for (const { sourceMemories } of cards) {
            const live = cardTitleSources(sourceMemories, visible);
            if (!live.length) throw new CoreError("revision_conflict");
            for (const { id: memoryId, revision } of live) sources.set(memoryId, { memoryId, revision });
          }
        }
        checkTopicParents(db, scope, items);
        const result = createTopics(db, scope, items, [...sources.values()], uniqueTitleCardSources(
          contributors.map(({ id: cardId, contentHash }) => ({ cardId, contentHash }))));
        bumpTopics(db, scope, result.createdTopics, new Set());
        return result;
      },
    })),
  };
}

/** @returns {never} */
function unavailableCardPlacement() {
  throw new CoreError("capability_unavailable");
}
