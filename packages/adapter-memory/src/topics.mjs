import {
  CoreError, REOFFERS, TOPIC_RETRYABLE_CODES, coalesceNewTopics, compareCatalogTopics, compareHostedTopicIds, compareHostedTopics,
  compareSortKey, compareUnfiled, compareUtf8, hostedTopicListPage, hostedTopicMemberPage, isErrorCode,
  memoryGuards, placementOfferState, placementProposal, placementTopic, planTopicRegroup, readUnfiledCursor, titleKey, topicRegroupSnapshot, unfiledDigestInput, unfiledPage, uniqueIds,
  parseTitleCardSources, uniqueTitleCardSources, validHostedTopicId,
} from "@cairn-ink/core";
import { deliveryMaskFacts } from "../../core/src/privacy/mask-evidence.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { MAX_ISLANDS } from "../../core/src/topics/regroup-plan.mjs";
import { documentCardStaleness } from "@cairn-ink/core/routing";
import { decodePayload, encodePayload, newestFirst } from "./cursor.mjs";
import { writeTime } from "./memory-store.mjs";
import { hasReplacedCitation, memoryCorrectionEvidence } from "./privacy.mjs";
import { hasMaskedCardFacts } from "./retrieval.mjs";
import { dropMemoryPlacement } from "./unit-of-work.mjs";
import { snapshotArray, validateCardId, validateLimit, validateMemoryId, validateTime, writeNamespace } from "./validation.mjs";

/** @import {NewPlacementTopic, PlacementProposal} from "@cairn-ink/core" */
/** @import {CardPlacementProposal, HostedTopicMemberPage, HostedTopicPage, Scope, StoredDocumentCardRecord, Topic, TopicCardPlacementGuard, TopicPage, BoundTopicRegroupProposal, TopicRegroupSnapshot, TopicStore, Tx} from "@cairn-ink/core/ports" */
/** @import {DocumentCardMemoryState} from "@cairn-ink/core/routing" */
/** @import {State} from "./unit-of-work.mjs" */
/** @import {CardOutcome, Failure, Outcome, StoredTopic, TopicState} from "./topics.d.mts" */
/** @typedef {{id: string, updatedAtUs: bigint}} Member */

/** @param {State} state @param {Scope["namespace"]} namespace */
function ensureTopicState(state, namespace) {
  let scoped = state.topics.get(namespace);
  if (!scoped) {
    scoped = { topics: new Map(), outcomes: new Map(), failures: new Map(), cardOutcomes: new Map(), cardFailures: new Map() };
    state.topics.set(namespace, scoped);
  }
  return scoped;
}

/** @param {State} state @param {Scope} scope @param {ReturnType<typeof import("./fact-match.mjs").createFactMatcher>} matchFacts */
function visibility(state, scope, matchFacts) {
  const rows = state.rows.get(scope.namespace);
  const policy = matchFacts(state.facts, scope, state.forgottenSources);
  /** @param {string} id */
  const current = (id) => {
    const entry = rows?.get(id);
    return entry && !entry.row.historical && !policy.hides(entry) ? entry.row : undefined;
  };
  return {
    current,
    /** @param {StoredTopic} topic @returns {Topic} */
    topic({ id, level, title, parentIds, sources }) {
      const visible = sources.every(({ memoryId, revision }) => current(memoryId)?.revision === revision);
      return { id, level, title: visible ? title : null, parentIds: [...parentIds] };
    },
  };
}

/** Certify a pre-change state before it can accept title writes.
 * @param {State["topics"]} topics
 */
export function certifyLegacyTopicTitles(topics) {
  for (const scope of topics.values()) {
    for (const topic of scope.topics.values()) {
      topic.cardSources = [];
      delete topic.cardSourcesRetired;
    }
  }
  return topics;
}

/** @param {State} state @param {Scope["namespace"]} namespace @param {string} cardId */
export function retireCardTitles(state, namespace, cardId) {
  for (const topic of state.topics.get(namespace)?.topics.values() ?? []) {
    if (parseTitleCardSources(topic.cardSources)?.some(source => source.cardId === cardId)) topic.cardSourcesRetired = true;
  }
}

/** @param {TopicState} scoped @param {StoredTopic} topic */
function memberTopics(scoped, topic) {
  return topic.level === "L1" ? [topic.id] : [...scoped.topics.values()]
    .filter(({ parentIds }) => parentIds.includes(topic.id)).map(({ id }) => id);
}

/** @template {Outcome | CardOutcome} T
 * @param {Map<string, T>} outcomes @param {string[]} children @param {(id: string, outcome: T) => boolean} isVisible
 * @param {(a: Member, b: Member) => number} [order] */
function visibleMembers(outcomes, children, isVisible, order = newestFirst) {
  /** @type {Member[]} */
  const members = [];
  for (const [id, outcome] of outcomes) {
    if (!isVisible(id, outcome)) continue;
    const { memberships } = outcome;
    let newest;
    for (const child of children) {
      const placedAt = memberships.get(child);
      if (placedAt !== undefined && (newest === undefined || placedAt > newest)) newest = placedAt;
    }
    if (newest !== undefined) members.push({ id, updatedAtUs: newest });
  }
  return members.sort(order);
}

/** @param {Member} a @param {Member} b */
function hostedNewestFirst(a, b) {
  return compareSortKey(b.updatedAtUs, a.updatedAtUs) || compareHostedTopicIds(b.id, a.id);
}

/**
 * @template T
 * @param {T[]} rows @param {{cursor: string | null, limit: number}} query
 * @param {Scope} scope @param {string} method @param {string | null} filter @param {number} revision
 */
function page(rows, { cursor, limit }, { owner, namespace }, method, filter, revision) {
  validateLimit(limit);
  let offset = 0;
  if (cursor !== null) {
    const [kind, tokenOwner, tokenNamespace, tokenFilter, version, start, ...extra] = decodePayload(cursor);
    if (extra.length || kind !== method || tokenOwner !== owner || tokenNamespace !== namespace ||
        tokenFilter !== filter || typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 ||
        typeof start !== "number" || !Number.isSafeInteger(start) || start < 1) throw new CoreError("invalid_cursor");
    if (version !== revision) throw new CoreError("cursor_stale");
    offset = start;
  }
  const items = rows.slice(offset, offset + limit);
  const next = offset + items.length;
  return { items, nextCursor: next < rows.length ? encodePayload([method, owner, namespace, filter, revision, next]) : null };
}

/** @param {Map<string, StoredTopic> | undefined} topics @param {string} id @param {Topic["level"]} level
 * @param {"revision_conflict"} [code] */
function checkParent(topics, id, level, code) {
  const parent = topics?.get(id);
  if (!parent) throw new CoreError(code ?? "not_found");
  if (parent.level !== level) throw new CoreError(code ?? "invalid_ref");
}

/** @param {CardOutcome} outcome */
function cardOutcomeStatus(outcome) {
  return outcome.status ?? (outcome.memberships.size ? "filed" : "unfiled");
}

/** @param {Outcome | undefined} outcome @param {number} revision */
function memoryOfferState(outcome, revision) {
  return outcome?.revision === revision ? outcome.reoffers ?? 0 : null;
}

/** @param {CardOutcome | undefined} outcome @param {string} contentHash */
function cardOfferState(outcome, contentHash) {
  if (outcome?.contentHash !== contentHash) return null;
  if (cardOutcomeStatus(outcome) === "unfiled") return outcome.unfiled?.attempts ?? 0;
}

/** @param {TopicState} scoped @param {CardOutcome} outcome */
function cardTopics(scoped, outcome) {
  return [...outcome.memberships.keys()].sort(compareUtf8)
    .map((id) => scoped.topics.get(id)).filter((topic) => topic?.level === "L1");
}

const placementBatchLimit = 5;
const placementArrayOptions = { strictKeys: true };

/** @param {State} state @param {Scope["namespace"]} namespace @param {string} cardId */
export function dropCardMemberships(state, namespace, cardId) {
  const memberships = state.topics.get(namespace)?.cardOutcomes.get(cardId)?.memberships;
  const dropped = memberships?.size ?? 0;
  memberships?.clear();
  return dropped;
}

/** @param {State} state @param {Scope["namespace"]} namespace @param {string} cardId */
export function dropCardPlacement(state, namespace, cardId) {
  const scoped = state.topics.get(namespace);
  scoped?.cardOutcomes.delete(cardId);
  scoped?.cardFailures.delete(cardId);
}

/** @param {Pick<StoredDocumentCardRecord, "sourceMemories" | "stale">} card
 * @param {ReturnType<typeof visibility>["current"]} current @param {State} state */
function cardIsStale(card, current, state) {
  /** @type {Map<string, DocumentCardMemoryState>} */
  const memoryStates = new Map();
  for (const source of card.sourceMemories) {
    const row = source && current(source.id);
    if (row) memoryStates.set(source.id, {
      status: "visible", revision: row.revision, ...memoryCorrectionEvidence(state, row.scope, source),
    });
  }
  return documentCardStaleness({ card, memoryStates });
}

/** @param {StoredDocumentCardRecord} card @param {ReturnType<typeof visibility>["current"]} current */
function cardTitleSources(card, current) {
  return card.sourceMemories.filter(({ id, revision }) => current(id)?.revision === revision);
}

/** @param {readonly string[]} callerIds @param {import("@cairn-ink/core").ErrorCode} code */
function failureIds(callerIds, code) {
  if (!isErrorCode(code)) throw new CoreError("invalid_input");
  const ids = snapshotArray(callerIds);
  if (ids.some((id) => typeof id !== "string" || !id)) throw new CoreError("invalid_input");
  return new Set(ids);
}

/** @template T @param {T} value @param {readonly string[]} allowed */
function placementFields(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowed.includes(key))) throw new CoreError("invalid_input");
  return value;
}

/** @param {readonly TopicCardPlacementGuard[]} input @param {Iterable<string>} cardIds */
function snapshotCardGuards(input, cardIds) {
  const ids = new Set(cardIds);
  const guards = new Map(snapshotArray(input, { ...placementArrayOptions, maxLength: ids.size }).map(guard => {
    const { cardId, contentHash, offerState } = placementFields(guard, ["cardId", "contentHash", "offerState"]);
    if (!ids.delete(cardId) || typeof contentHash !== "string" || !contentHash) throw new CoreError("invalid_input");
    return [cardId, { contentHash, offerState: placementOfferState(offerState) }];
  }));
  if (ids.size) throw new CoreError("invalid_input");
  return guards;
}

/** @param {NewPlacementTopic} input */
function snapshotNewTopic(input) {
  const { title, parentL2Ids, newL2Title } = placementFields(input, ["title", "parentL2Ids", "newL2Title"]);
  return { title, parentL2Ids: snapshotArray(parentL2Ids, { ...placementArrayOptions, maxLength: 3 }), newL2Title };
}

/** @param {PlacementProposal} proposal */
function snapshotPlacementProposal(proposal) {
  const { items } = placementFields(proposal, ["items"]);
  return {
    items: snapshotArray(items, { ...placementArrayOptions, maxLength: placementBatchLimit }).map((item) => {
      const { memoryId, parentIds, newL1 } = placementFields(item, ["memoryId", "parentIds", "newL1"]);
      const parents = snapshotArray(parentIds, { ...placementArrayOptions, maxLength: 3 });
      if (newL1 === undefined) return { memoryId, parentIds: parents };
      return { memoryId, parentIds: parents, newL1: snapshotNewTopic(newL1) };
    }),
  };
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
 * @param {BoundTopicRegroupProposal} proposal @param {() => string} newId
 * @param {Set<string>} protectedIslands @param {Set<string>} protectedMembers
 * @param {() => ReadonlyMap<string, string>} islandKeys
 */
function regroupWritePlan(snapshot, proposal, newId, protectedIslands, protectedMembers, islandKeys) {
  const plan = planTopicRegroup(snapshot, proposal, newId);
  if (!protectedIslands.size && !protectedMembers.size) return plan;

  const storedKeys = islandKeys();
  const hiddenKeys = new Set([...protectedIslands].map(id => storedKeys.get(id)));
  if (plan.titles.some(({ title }) => hiddenKeys.has(titleKey(title)))) throw new CoreError("moc_title_conflict");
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
export function createTopicStore(port, flags, newId, now, matchFacts, {
  topicRetryAfterMs = 3_600_000, topicMaxAttempts = 3,
}, cardVisible, maskedTopicSourceReader) {
  /** @param {State} state @param {string} owner @param {Scope["namespace"]} namespace */
  const view = (state, owner, namespace) => visibility(state, { owner, namespace }, matchFacts);

  // Resolve membership before any synchronous count, ordering or cursor.
  // Regroup keeps the original view as its separate protection baseline.
  /** @param {State} state @param {Scope} scope @param {Iterable<string>} [ids] */
  async function deliveryCurrent(state, scope, ids) {
    const { current } = visibility(state, scope, matchFacts);
    const delivery = matchFacts.delivery?.(state, scope.owner);
    const rows = state.rows.get(scope.namespace);
    if (!delivery || !rows) return current;
    const hidden = new Set();
    for (const id of ids ?? rows.keys()) {
      const entry = rows.get(id);
      if (entry && current(id) && await delivery.hides(entry)) hidden.add(id);
    }
    return (/** @type {string} */ id) => hidden.has(id) ? undefined : current(id);
  }

  /** @param {State} state @param {Scope} scope */
  function titleReader(state, scope) {
    const { current, topic: originalTopic } = view(state, scope.owner, scope.namespace);
    const readMask = maskedTopicSourceReader?.(state, scope);
    const entries = state.rows.get(scope.namespace);
    /** @type {Map<string, Promise<boolean>>} */
    const checks = new Map();
    /** @param {string} id @param {number} revision */
    async function source(id, revision) {
      if (current(id)?.revision !== revision) return false;
      if (!readMask) return true;
      let result = checks.get(id);
      if (!result) {
        result = readMask(entries?.get(id)?.receipts ?? []);
        checks.set(id, result);
      }
      return result;
    }
    /** @param {StoredTopic} row */
    async function topic(row) {
      const result = originalTopic(row);
      if (result.title !== null && readMask) {
        for (const { memoryId, revision } of row.sources) {
          if (!await source(memoryId, revision)) return { ...result, title: null };
        }
      }
      return result;
    }
    return { current, source, topic, originalTopic };
  }
  /** @param {Failure} failure @param {() => number} readNow */
  const mayRetry = (failure, readNow) => TOPIC_RETRYABLE_CODES.includes(failure.code) &&
    failure.attempts < topicMaxAttempts && readNow() - failure.failedAtMs >= topicRetryAfterMs;

  /** @param {State} state @param {Scope["namespace"]} namespace
   * @param {Array<PlacementProposal["items"][number] | CardPlacementProposal["items"][number]>} items
   * @param {StoredTopic["sources"]} sources @param {NonNullable<StoredTopic["cardSources"]>} [cardSources] */
  function planTopics(state, namespace, items, sources, cardSources = []) {
    const existing = state.topics.get(namespace)?.topics;
    for (const item of items) {
      const { parentIds, newL1 } = item;
      const code = "cardId" in item ? "revision_conflict" : undefined;
      for (const id of parentIds) checkParent(existing, id, "L1", code);
      for (const id of newL1?.parentL2Ids ?? []) checkParent(existing, id, "L2");
    }
    if (items.some(({ newL1 }) => newL1)) {
      const titles = new Set([...(existing?.values() ?? [])].map(({ title, level }) => level + titleKey(title)));
      for (const { newL1 } of items) {
        if (newL1 && (titles.has("L1" + titleKey(newL1.title)) ||
            (newL1.newL2Title && titles.has("L2" + titleKey(newL1.newL2Title))))) {
          throw new CoreError("moc_title_conflict");
        }
      }
    }
    const { newL1, newL2 } = coalesceNewTopics(items);
    const allocated = new Set(newL1.size ? [...state.topics.values()].flatMap(({ topics }) => [...topics.keys()]) : []);
    /** @param {Topic["level"]} level @param {string} title @param {string[]} parentIds @returns {StoredTopic} */
    function create(level, title, parentIds) {
      const id = newId();
      if (typeof id !== "string" || !id || allocated.has(id)) throw new CoreError("internal_error");
      allocated.add(id);
      return { id, level, title, parentIds, sources, cardSources };
    }
    const l2s = new Map([...newL2].map(([key, plan]) => [key, create("L2", plan.title, [])]));
    const l1s = new Map([...newL1].map(([key, plan]) => [key, create("L1", plan.title, [
      ...plan.parentL2Ids, ...[...plan.newParentKeys].map((parent) => /** @type {StoredTopic} */ (l2s.get(parent)).id),
    ])]));
    return {
      created: [...l2s.values(), ...l1s.values()],
      /** @param {Pick<CardPlacementProposal["items"][number], "parentIds" | "newL1">} item */
      topicIds({ parentIds, newL1 }) {
        return newL1 ? [...parentIds, /** @type {StoredTopic} */ (l1s.get(titleKey(newL1.title))).id] : parentIds;
      },
    };
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {string} cardId @param {string} contentHash
   * @param {ReturnType<typeof visibility>["current"]} current
   * @param {ReturnType<NonNullable<typeof cardVisible.forScope>>} [check] */
  async function visibleCardAt(tx, state, scope, cardId, contentHash, current, check) {
    const card = state.documentCards.get(scope.namespace)?.get(cardId)?.card;
    if (card?.contentHash === contentHash &&
      !cardIsStale(card, current, state) &&
      (check ? await check(card) : await cardVisible(tx, state, scope, card))) return card;
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {boolean} [originalOnly] */
  function cardVisibilityForScope(tx, state, scope, originalOnly = false) {
    return cardVisible.forScope?.(tx, state, scope, originalOnly) ??
      (/** @type {Parameters<typeof cardVisible>[3]} */ card => cardVisible(tx, state, scope, card));
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {StoredTopic[]} rows
   * @param {boolean} [originalOnly] */
  async function visibleTitles(tx, state, scope, rows, originalOnly = false) {
    const { current, topic, originalTopic } = titleReader(state, scope);
    const projected = originalOnly ? rows.map(originalTopic) : await Promise.all(rows.map(topic));
    /** @type {Map<string, NonNullable<StoredTopic["cardSources"]>>} */
    const proofs = new Map();
    /** @type {Map<string, string | undefined>} */
    const hashes = new Map();
    const check = flags.documentCards ? cardVisibilityForScope(tx, state, scope, originalOnly) : undefined;
    for (const [i, row] of rows.entries()) {
      const sources = row.cardSourcesRetired ? null : parseTitleCardSources(row.cardSources);
      if (projected[i].title === null) continue;
      let visible = sources !== null;
      for (const { cardId, contentHash } of sources ?? []) {
        if (!hashes.has(cardId)) {
          const hash = state.documentCards.get(scope.namespace)?.get(cardId)?.card.contentHash;
          const card = check && hash !== undefined
            ? await visibleCardAt(tx, state, scope, cardId, hash, current, check) : undefined;
          hashes.set(cardId, card?.contentHash);
        }
        if (hashes.get(cardId) !== contentHash) {
          visible = false;
          break;
        }
      }
      if (visible && sources) proofs.set(row.id, sources);
      else projected[i].title = null;
    }
    return { projected, proofs };
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {TopicState} scoped
   * @param {Set<string>} [protectedMembers] @param {Set<string>} [originalCards] */
  async function visibleFiledCards(tx, state, scope, scoped, protectedMembers, originalCards) {
    const { current } = visibility(state, scope, matchFacts);
    const ids = new Set();
    const disposition = protectedMembers && cardVisible.dispositionForScope?.(tx, state, scope);
    const original = originalCards && cardVisibilityForScope(tx, state, scope, true);
    const check = disposition ? async (/** @type {Parameters<typeof cardVisible>[3]} */ card) => {
      const result = await disposition(card);
      if (result === "masked-only" || result === "unavailable") {
        if (await original?.(card)) originalCards?.add(card.id);
        for (const id of scoped.cardOutcomes.get(card.id)?.memberships.keys() ?? []) protectedMembers?.add(id);
      }
      return result === "visible";
    } : cardVisibilityForScope(tx, state, scope);
    for (const [id, { contentHash, memberships }] of scoped.cardOutcomes) {
      if (memberships.size && await visibleCardAt(tx, state, scope, id, contentHash, current, check)) ids.add(id);
    }
    return ids;
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope */
  async function regroupSnapshot(tx, state, scope) {
    const scoped = state.topics.get(scope.namespace);
    const { current, source } = titleReader(state, scope);
    const rows = [...(scoped?.topics.values() ?? [])];
    /** @type {Set<string>} */
    const protectedMembers = new Set();
    /** @type {Map<string, number>} */
    const counts = new Map();
    /** @type {Map<string, number>} */
    const originalCounts = new Map();
    /** @param {Map<string, number>} tally @param {Map<string, bigint>} memberships */
    const count = (tally, memberships) => {
      for (const id of memberships.keys()) tally.set(id, (tally.get(id) ?? 0) + 1);
    };
    if (scoped) {
      for (const [id, outcome] of scoped.outcomes) {
        if (current(id)?.revision !== outcome.revision) continue;
        count(originalCounts, outcome.memberships);
        if (await source(id, outcome.revision)) count(counts, outcome.memberships);
        else {
          for (const topicId of outcome.memberships.keys()) protectedMembers.add(topicId);
        }
      }
      if (flags.documentCards) {
        const originalCards = new Set();
        const cards = await visibleFiledCards(tx, state, scope, scoped, protectedMembers, originalCards);
        for (const [id, { memberships }] of scoped.cardOutcomes) {
          if (cards.has(id)) count(counts, memberships);
          if (cards.has(id) || originalCards.has(id)) count(originalCounts, memberships);
        }
      }
    }
    const { projected: catalog, proofs } = await visibleTitles(tx, state, scope, rows);
    const { projected: original } = await visibleTitles(tx, state, scope, rows, true);
    /** @type {Set<string>} */
    const frozenIslands = new Set();
    let withheldTitle = false;
    for (const [i, { id, level, title }] of catalog.entries()) {
      if (title !== null || original[i].title === null) continue;
      withheldTitle = true;
      if (level === "L2") frozenIslands.add(id);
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
    const sources = new Map(visible.map(({ id }) => [id,
      scoped?.topics.get(id)?.sources.map(source => ({ ...source })) ?? []]));
    let modeBasis;
    if (withheldTitle || protectedMembers.size) {
      const originalBasis = regroupModeBasis(original, originalCounts, true);
      if (JSON.stringify(originalBasis) !== JSON.stringify(regroupModeBasis(visible, counts, false))) modeBasis = originalBasis;
    }
    const snapshot = topicRegroupSnapshot(state.indexRevision, visible, counts, sources, proofs, modeBasis);
    return { snapshot, protectedIslands: frozenIslands, protectedMembers };
  }

  /**
   * @overload
   * @param {Tx} tx @param {Scope} scope @param {string} topicId @param {HostedTopicPage} query
   * @returns {Promise<HostedTopicMemberPage>}
   */
  /**
   * @overload
   * @param {Tx} tx @param {Scope} scope @param {string} topicId
   * @param {TopicPage & {projection?: "hosted"}} query
   * @returns {Promise<import("@cairn-ink/core/ports").TopicMemberPage>}
   */
  /** @param {Tx} tx @param {Scope} scope @param {string} topicId
   * @param {TopicPage & {projection?: "hosted"}} query */
  async function members(tx, scope, topicId, query) {
    return port.read(tx, scope, async (getState) => {
      const namespace = writeNamespace(scope);
      const hosted = query.projection === "hosted";
      if (hosted && namespace !== null) throw new CoreError("capability_unavailable");
      const state = getState();
      const scoped = state.topics.get(namespace);
      const topic = scoped?.topics.get(topicId);
      const selection = { owner: tx.owner, namespace };
      const current = await deliveryCurrent(state, selection, scoped?.outcomes.keys() ?? []);
      const { projected: [visibleTopic] } = await visibleTitles(tx, state, selection, topic ? [topic] : []);
      const children = scoped && topic ? memberTopics(scoped, topic) : [];
      /** @param {string} id @param {Outcome} outcome */
      const memoryVisible = (id, outcome) => current(id)?.revision === outcome.revision;
      async function cardRows() {
        if (!flags.documentCards || !scoped || !children.length) return [];
        const cards = await visibleFiledCards(tx, state, selection, scoped);
        return visibleMembers(scoped.cardOutcomes, children, id => cards.has(id));
      }
      if (hosted) {
        if (!validHostedTopicId(topicId) || !scoped || !topic) throw new CoreError("not_found");
        const page = hostedTopicMemberPage(query, selection, topicId, state.indexRevision);
        const rows = visibleMembers(scoped.outcomes, children, memoryVisible, hostedNewestFirst)
          .map(({ id, updatedAtUs }) => ({ id, placedAtUs: updatedAtUs }));
        const { id, level, title } = visibleTopic;
        const { items, nextCursor } = page.seek(rows);
        const hasMembers = rows.length > 0 || (title !== null && (await cardRows()).length > 0);
        return { topic: { id, level, title: hasMembers ? title : null },
          items: items.map(member => ({ kind: "memory", ...member })), nextCursor };
      }
      const memories = scoped && topic
        ? visibleMembers(scoped.outcomes, children, memoryVisible) : [];
      const cards = await cardRows();
      const rows = [...memories.map(memory => ({ ...memory, kind: /** @type {const} */ ("memory") })),
        ...cards.map(card => ({ ...card, kind: /** @type {const} */ ("card") }))];
      if (cards.length) rows.sort((a, b) => newestFirst(a, b) || compareUtf8(b.kind, a.kind));
      const result = page(rows, query, selection, "members", topicId, state.indexRevision);
      const header = topic ? { id: topic.id, level: topic.level, title: rows.length ? visibleTopic.title : null } : undefined;
      return { ...result, ...(header && { topic: header }),
        items: result.items.map(({ kind, id, updatedAtUs }) => ({ kind, id, placedAtUs: updatedAtUs })) };
    });
  }

  return {
    async memoryCounts(tx, scope) {
      return port.read(tx, scope, async (getState) => {
        if (writeNamespace(scope) !== null) throw new CoreError("capability_unavailable");
        const state = getState();
        const scoped = state.topics.get(null);
        const current = await deliveryCurrent(state, { owner: tx.owner, namespace: null });
        let memoryCount = 0;
        let pending = 0;
        for (const id of state.rows.get(null)?.keys() ?? []) {
          const row = current(id);
          if (!row) continue;
          memoryCount++;
          const outcome = scoped?.outcomes.get(id);
          if (outcome?.revision === row.revision && !outcome.reoffers) continue;
          const failure = scoped?.failures.get(id);
          if (failure?.revision !== row.revision || failure.attempts < topicMaxAttempts) pending++;
        }
        return { memoryCount, pending };
      });
    },

    async unfiled(tx, scope, { cursor, limit }) {
      return port.read(tx, scope, async (getState) => {
        if (writeNamespace(scope) !== null) throw new CoreError("capability_unavailable");
        const position = readUnfiledCursor(tx.owner, cursor, limit);
        const state = getState();
        const revision = state.indexRevision;
        if (position && position.revision !== revision) throw new CoreError("cursor_stale");
        const scoped = state.topics.get(null);
        const current = await deliveryCurrent(state, { owner: tx.owner, namespace: null });
        const rows = [];
        for (const [id, outcome] of scoped?.outcomes ?? []) {
          if ([...outcome.memberships.keys()].some(topicId => scoped?.topics.get(topicId)?.level === "L1")) continue;
          const row = current(id);
          if (row?.revision === outcome.revision) {
            rows.push({ id, revision: row.revision, createdAtUs: BigInt(row.createdAtMs) * 1000n });
          }
        }
        const digest = await sha256Hex(unfiledDigestInput(rows));
        const page = rows.filter(row => !position || compareUnfiled(row, position) > 0).sort(compareUnfiled);
        return unfiledPage(tx.owner, revision, digest, rows.length, page, limit, position);
      });
    },

    async pending(tx, scope, { limit, includeOfferState }) {
      return port.read(tx, scope, async (getState) => {
        const namespace = writeNamespace(scope);
        validateLimit(limit);
        if (limit > placementBatchLimit) throw new CoreError("invalid_input");
        const state = getState();
        const scoped = state.topics.get(namespace);
        const { current } = view(state, tx.owner, namespace);
        const delivery = matchFacts.delivery?.(state, tx.owner);
        // Only rows that can fill this page need a source verdict. A denied
        // row consumes no slot, even at the front of the ordered prefix.
        const entries = [...(state.rows.get(namespace)?.values() ?? [])]
          .filter(({ row: { id, revision } }) => {
            const outcome = scoped?.outcomes.get(id);
            return outcome?.revision !== revision || outcome.reoffers;
          })
          .sort(({ row: a }, { row: b }) =>
            compareSortKey(writeTime(a.createdAtMs).updatedAtUs, writeTime(b.createdAtMs).updatedAtUs) ||
            compareUtf8(a.id, b.id));
        /** @type {number | undefined} */
        let nowMs;
        const results = [];
        for (const entry of entries) {
          const { id, revision } = entry.row;
          if (!current(id) || (delivery && await delivery.hides(entry))) continue;
          const failure = scoped?.failures.get(id);
          if (failure?.revision === revision && !mayRetry(failure, () => nowMs ??= now())) continue;
          results.push({ memoryId: id, revision,
            ...(includeOfferState && { offerState: memoryOfferState(scoped?.outcomes.get(id), revision) }),
          });
          if (results.length === limit) break;
        }
        return results;
      });
    },

    async pendingCards(tx, scope, query) {
      return port.read(tx, scope, async (getState) => {
        const namespace = writeNamespace(scope);
        const { limit, cardIds, includeTitleSources, includeOfferState } = query;
        validateLimit(limit);
        if (limit > placementBatchLimit) throw new CoreError("invalid_input");
        if (!flags.documentCards) return [];
        const selected = cardIds && new Set(snapshotArray(cardIds, { maxLength: placementBatchLimit }).map(validateCardId));
        const selection = { owner: tx.owner, namespace };
        const state = getState();
        const scoped = state.topics.get(namespace);
        const { current } = view(state, tx.owner, namespace);
        /** @type {number | undefined} */
        let nowMs;
        const candidates = [...(state.documentCards.get(namespace)?.values() ?? [])]
          .flatMap(({ card, createdAtMs }) => {
            if (!card || (selected && !selected.has(card.id)) || cardIsStale(card, current, state)) return [];
            const failure = scoped?.cardFailures.get(card.id);
            if (failure?.contentHash === card.contentHash && !mayRetry(failure, () => nowMs ??= now())) return [];
            const outcome = scoped?.cardOutcomes.get(card.id);
            if (outcome?.contentHash === card.contentHash) {
              const { unfiled } = outcome;
              const attempts = unfiled?.attempts ?? 0;
              return cardOutcomeStatus(outcome) === "unfiled" && attempts < topicMaxAttempts &&
                (attempts <= REOFFERS || (nowMs ??= now()) - (unfiled?.placedAtMs ?? createdAtMs) >= topicRetryAfterMs)
                ? [{ card, createdAtMs, retry: 1, offerState: attempts }] : [];
            }
            return [{ card, createdAtMs, retry: 0, offerState: null }];
          })
          .sort((a, b) => a.retry - b.retry || a.createdAtMs - b.createdAtMs || compareUtf8(a.card.id, b.card.id));
        const pending = [];
        const check = hasMaskedCardFacts(state, selection, candidates) && cardVisible.dispositionForScope?.(tx, state, selection);
        const legacyCheck = check ? undefined : cardVisibilityForScope(tx, state, selection);
        const titles = includeTitleSources ? titleReader(state, selection) : undefined;
        for (const { card, offerState } of candidates) {
          if (pending.length >= limit) break;
          const replaced = hasReplacedCitation(state, card);
          if (replaced && legacyCheck && !await legacyCheck(card)) continue;
          if (check) {
            const disposition = await check(card);
            if (disposition === "masked-only" || disposition === "unavailable" ||
                (replaced && disposition === "original-hidden")) continue;
          }
          const titleSources = [];
          if (titles) {
            for (const link of cardTitleSources(card, current)) {
              if (await titles.source(link.id, link.revision)) titleSources.push(link);
            }
          }
          pending.push({ cardId: card.id, contentHash: card.contentHash,
            ...(includeOfferState && { offerState }),
            ...(titles && { titleSources }) });
        }
        return pending;
      });
    },

    async catalog(tx, scope, query) {
      return port.read(tx, scope, async (getState) => {
        const namespace = writeNamespace(scope);
        const state = getState();
        const { indexRevision } = state;
        const stored = [...(state.topics.get(namespace)?.topics.values() ?? [])];
        const rows = state.rows.get(namespace);
        const selection = { owner: tx.owner, namespace };
        // Only forgotten receipts remove a topic. Other facts affect title visibility.
        const receiptPolicy = matchFacts(new Map(), selection, state.forgottenSources);
        const denied = new Set(stored.filter(topic => state.forgottenSources.size && topic.sources.some(({ memoryId }) => {
          const entry = rows?.get(memoryId);
          if (!entry) return false;
          try {
            return receiptPolicy.hides(entry);
          } catch {
            return true;
          }
        })).map(topic => topic.id));
        const { projected } = await visibleTitles(tx, state, selection,
          stored.filter(topic => !denied.has(topic.id)));
        for (const topic of projected) topic.parentIds = topic.parentIds.filter(id => !denied.has(id));
        const topics = projected.sort(compareCatalogTopics);
        const result = page(topics, query, selection, "catalog", null, indexRevision);
        const snapshot = { ...result, exhausted: result.nextCursor === null, indexRevision };
        if (deliveryMaskFacts(state.facts.values(), tx.owner)) Object.defineProperty(snapshot, "ownerMarked", { value: true });
        return snapshot;
      });
    },

    async regroupSnapshot(tx, scope) {
      return port.read(tx, scope, async getState =>
        (await regroupSnapshot(tx, getState(), { owner: tx.owner, namespace: writeNamespace(scope) })).snapshot);
    },

    async applyRegroup(tx, scope, indexRevision, callerProposal) {
      return port.write(tx, scope, "conditional", () => {
        const namespace = writeNamespace(scope);
        /** @type {BoundTopicRegroupProposal} */
        const proposal = structuredClone(callerProposal);
        if (!Number.isSafeInteger(indexRevision) || indexRevision < 0) throw new CoreError("invalid_input");
        return async (getState, markDirty) => {
          const state = getState();
          if (indexRevision !== state.indexRevision) throw new CoreError("topic_index_moved");
          const { snapshot, protectedIslands, protectedMembers } =
            await regroupSnapshot(tx, state, { owner: tx.owner, namespace });
          const allocated = new Set([...state.topics.values()].flatMap(({ topics }) => [...topics.keys()]));
          /** @type {Map<string, string> | undefined} */
          let storedKeys;
          const islandKeys = () => storedKeys ??= new Map(
            [...(state.topics.get(namespace)?.topics.values() ?? [])]
              .filter(({ level }) => level === "L2").map(({ id, title }) => [id, titleKey(title)]));
          const { titles, assignments, deleted, counts } = regroupWritePlan(snapshot, proposal, () => {
            const id = newId();
            if (allocated.has(id)) throw new CoreError("internal_error");
            return id;
          }, protectedIslands, protectedMembers, islandKeys);
          if (!titles.length && !assignments.length && !deleted.length) return counts;
          const scoped = ensureTopicState(state, namespace);
          const replaced = new Set([...deleted, ...titles.map(({ id }) => id)]);
          const names = new Set([...islandKeys()].filter(([id]) => !replaced.has(id)).map(([, key]) => key));
          for (const { title } of titles) {
            const name = titleKey(title);
            if (names.has(name)) throw new CoreError("moc_title_conflict");
            names.add(name);
          }
          for (const id of deleted) scoped.topics.delete(id);
          for (const { id, title, sources, cardSources } of titles) {
            scoped.topics.set(id, { id, level: "L2", title, parentIds: [], sources, cardSources });
          }
          for (const { id, parentIds } of assignments) {
            const topic = scoped.topics.get(id);
            if (topic) topic.parentIds = parentIds;
          }
          markDirty();
          return counts;
        };
      });
    },

    async applyPlacement(tx, scope, basedOn, proposal) {
      return port.write(tx, scope, "conditional", () => {
        const namespace = writeNamespace(scope);
        const { items } = placementProposal(snapshotPlacementProposal(proposal), undefined, placementBatchLimit);
        const indexRevision = basedOn?.indexRevision;
        if (!Number.isSafeInteger(indexRevision) || indexRevision < 0) throw new CoreError("invalid_input");
        const guards = memoryGuards(snapshotArray(basedOn.memoryRevisions, { ...placementArrayOptions, maxLength: items.length }),
          items.map(({ memoryId }) => memoryId));
        return (getState, markDirty, run) => {
          const state = getState();
          if (indexRevision !== state.indexRevision) throw new CoreError("topic_index_moved");
          const revisions = new Map(guards.map(({ memoryId, revision }) => [memoryId, revision]));
          const { current, topic } = view(state, tx.owner, namespace);
          for (const { memoryId, revision } of guards) {
            if (current(memoryId)?.revision !== revision) throw new CoreError("revision_conflict");
          }

          const previous = state.topics.get(namespace);
          const stale = new Set(guards.filter(({ memoryId, revision, offerState }) =>
            offerState !== undefined && memoryOfferState(previous?.outcomes.get(memoryId), revision) !== offerState)
            .map(({ memoryId }) => memoryId));
          if (stale.size === items.length) throw new CoreError("revision_conflict");
          const fresh = items.filter(({ memoryId }) => !stale.has(memoryId));
          const { created, topicIds } = planTopics(state, namespace, fresh, guards.filter(({ memoryId }) => !stale.has(memoryId)));
          const placed = fresh.map((item) => ({ memoryId: item.memoryId, topicIds: topicIds(item) }));

          let changed = created.length > 0;
          /** @type {bigint | undefined} */
          let placedAtUs;
          const readPlacementTime = () => {
            if (placedAtUs === undefined) {
              const nowMs = now();
              validateTime(nowMs);
              placedAtUs = writeTime(nowMs).updatedAtUs;
            }
            return placedAtUs;
          };
          /** @type {Map<string, Outcome>} */
          const updates = new Map();
          for (const { memoryId, topicIds } of placed) {
            const revision = /** @type {number} */ (revisions.get(memoryId));
            const before = previous?.outcomes.get(memoryId);
            const sameRevision = before?.revision === revision;
            const remaining = sameRevision ? before.reoffers ?? 0 : 0;
            if (sameRevision && !remaining && before.memberships.size === topicIds.length &&
                topicIds.every((id) => before.memberships.has(id))) continue;

            const memberships = new Map();
            for (const id of topicIds) {
              const previousTime = before?.revision === revision ? before.memberships.get(id) : undefined;
              memberships.set(id, previousTime ?? readPlacementTime());
            }
            if (topicIds.length || (before?.revision === revision && before.memberships.size)) changed = true;
            const reoffers = topicIds.length ? 0 : sameRevision ? Math.max(0, remaining - 1) : REOFFERS;
            updates.set(memoryId, { revision, memberships, ...(reoffers > 0 && { reoffers }) });
          }

          if (changed || updates.size) {
            const scoped = ensureTopicState(state, namespace);
            for (const row of created) scoped.topics.set(row.id, row);
            for (const [id, outcome] of updates) scoped.outcomes.set(id, outcome);
            if (changed) markDirty();
            else run.stateWritten = true;
          }
          return { placed, createdTopics: created.map(topic),
            ...(stale.size && { stale: [...stale].map(memoryId => ({ memoryId, code: /** @type {const} */ ("revision_conflict") })) }) };
        };
      });
    },

    async markFailed(tx, scope, memoryIds, code, observed) {
      return port.write(tx, scope, "conditional", () => {
        const namespace = writeNamespace(scope);
        const ids = [...failureIds(memoryIds, code)];
        const guards = observed && new Map(memoryGuards(snapshotArray(observed, { maxLength: ids.length }), ids)
          .map(guard => [guard.memoryId, guard]));
        return (getState, _markDirty, run) => {
          const state = getState();
          const { current } = view(state, tx.owner, namespace);
          /** @type {number | undefined} */
          let failedAtMs;
          for (const id of ids) {
            const row = current(id);
            if (!row) continue;
            const guard = guards?.get(id);
            if (guard && (guard.revision !== row.revision || (guard.offerState !== undefined &&
                memoryOfferState(state.topics.get(namespace)?.outcomes.get(id), row.revision) !== guard.offerState))) continue;
            const { failures } = ensureTopicState(state, namespace);
            const previous = failures.get(id);
            const attempts = previous?.revision === row.revision ? previous.attempts + 1 : 1;
            failures.set(id, { revision: row.revision, code, attempts, failedAtMs: failedAtMs ??= now() });
            run.stateWritten = true;
          }
        };
      });
    },

    async applyCardPlacement(tx, scope, basedOn, proposal) {
      return port.write(tx, scope, "conditional", () => {
        const namespace = writeNamespace(scope);
        const selection = { owner: tx.owner, namespace };
        const { items: input } = placementFields(proposal, ["items"]);
        const items = snapshotArray(input, { ...placementArrayOptions, maxLength: placementBatchLimit }).map((item) => {
          const { cardId, parentIds, newL1 } = placementFields(item, ["cardId", "parentIds", "newL1"]);
          const parents = uniqueIds(snapshotArray(parentIds, { ...placementArrayOptions, maxLength: 3 }), 3);
          return { cardId: validateCardId(cardId), parentIds: parents,
            ...(newL1 !== undefined && { newL1: placementTopic(snapshotNewTopic(newL1)) }) };
        });
        const ids = new Set(items.map(({ cardId }) => cardId));
        if (!items.length || ids.size !== items.length) throw new CoreError("invalid_input");
        const indexRevision = basedOn?.indexRevision;
        if (!Number.isSafeInteger(indexRevision) || indexRevision < 0) throw new CoreError("invalid_input");
        const guards = snapshotCardGuards(basedOn.cards, ids);
        return async (getState, markDirty, run) => {
          const state = getState();
          if (indexRevision !== state.indexRevision) throw new CoreError("topic_index_moved");
          const previous = state.topics.get(namespace);
          const { current, topic } = view(state, tx.owner, namespace);
          const check = cardVisible.dispositionForScope?.(tx, state, selection);
          const legacyCheck = check ? undefined : cardVisibilityForScope(tx, state, selection);
          const stale = new Set();
          const skipped = new Set();
          const cards = [];
          for (const [id, { contentHash, offerState }] of guards) {
            const outcome = previous?.cardOutcomes.get(id);
            if (outcome?.contentHash === contentHash && outcome.status === "dropped") throw new CoreError("revision_conflict");
            const card = state.documentCards.get(namespace)?.get(id)?.card;
            if (card?.contentHash !== contentHash || cardIsStale(card, current, state)) throw new CoreError("revision_conflict");
            const disposition = check ? await check(card) : await legacyCheck?.(card) ? "visible" : "original-hidden";
            if (disposition === "original-hidden") throw new CoreError("revision_conflict");
            if (disposition !== "visible") {
              skipped.add(id);
              continue;
            }
            if (offerState !== undefined && cardOfferState(outcome, contentHash) !== offerState) stale.add(id);
            else cards.push(card);
          }
          if (stale.size === items.length) throw new CoreError("revision_conflict");
          const fresh = items.filter(({ cardId }) => !stale.has(cardId) && !skipped.has(cardId));
          if (!fresh.length && skipped.size) return { placed: [], createdTopics: [], skipped: [...skipped] };
          /** @type {Map<string, StoredTopic["sources"][number]>} */
          const sources = new Map();
          if (fresh.some(({ newL1 }) => newL1)) {
            for (const card of cards) {
              const live = cardTitleSources(card, current);
              if (!live.length) throw new CoreError("revision_conflict");
              for (const { id: memoryId, revision } of live) sources.set(memoryId, { memoryId, revision });
            }
          }
          const { created, topicIds } = planTopics(state, namespace, fresh, [...sources.values()], uniqueTitleCardSources(
            [...guards].map(([cardId, { contentHash }]) => ({ cardId, contentHash }))));
          const placed = fresh.map((item) => ({ cardId: item.cardId, topicIds: topicIds(item) }));

          /** @type {Map<string, CardOutcome>} */
          const updates = new Map();
          let changed = created.length > 0;
          /** @type {number | undefined} */
          let placedAtMs;
          /** @type {bigint | undefined} */
          let placedAtUs;
          const readClock = () => {
            const ms = placedAtMs ??= now();
            validateTime(ms);
            return ms;
          };
          for (const { cardId, topicIds } of placed) {
            const { contentHash } = /** @type {NonNullable<ReturnType<typeof guards.get>>} */ (guards.get(cardId));
            const outcome = previous?.cardOutcomes.get(cardId);
            const before = outcome?.contentHash === contentHash ? outcome : undefined;
            const existing = before?.memberships;
            if (topicIds.length && existing?.size === topicIds.length && topicIds.every((id) => existing.has(id))) continue;
            const attempts = before?.unfiled?.attempts ?? 0;
            if (!topicIds.length && attempts >= topicMaxAttempts) {
              throw new CoreError("revision_conflict");
            }
            const memberships = new Map(topicIds.map((id) => [id, existing?.get(id) ?? (placedAtUs ??= writeTime(readClock()).updatedAtUs)]));
            if (topicIds.length || existing?.size) changed = true;
            const status = topicIds.length ? "filed" : "unfiled";
            const unfiled = status === "filed" ? before?.unfiled : { attempts: attempts + 1, placedAtMs: readClock() };
            updates.set(cardId, { contentHash, memberships, status, ...(unfiled && { unfiled }) });
          }
          if (updates.size) {
            const { topics, cardOutcomes, cardFailures } = ensureTopicState(state, namespace);
            for (const row of created) topics.set(row.id, row);
            for (const [id, outcome] of updates) {
              cardOutcomes.set(id, outcome);
              cardFailures.delete(id);
            }
            if (changed) markDirty();
            else run.stateWritten = true;
          }
          return { placed, createdTopics: created.map(topic),
            ...(skipped.size && { skipped: [...skipped] }),
            ...(stale.size && { stale: [...stale].map(cardId => ({ cardId, code: /** @type {const} */ ("revision_conflict") })) }) };
        };
      });
    },

    async markCardsFailed(tx, scope, cardIds, code, observed) {
      return port.write(tx, scope, "conditional", () => {
        const namespace = writeNamespace(scope);
        const ids = failureIds(cardIds, code);
        const guards = observed && snapshotCardGuards(observed, ids);
        return async (getState, _markDirty, run) => {
          const state = getState();
          const selection = { owner: tx.owner, namespace };
          const cards = state.documentCards.get(namespace);
          const candidates = [...ids].flatMap(id => {
            const entry = cards?.get(id);
            return entry ? [entry] : [];
          });
          const check = hasMaskedCardFacts(state, selection, candidates) && cardVisible.dispositionForScope?.(tx, state, selection);
          /** @type {number | undefined} */
          let failedAtMs;
          for (const id of ids) {
            const card = cards?.get(id)?.card;
            if (!card) continue;
            const { contentHash } = card;
            const outcome = state.topics.get(namespace)?.cardOutcomes.get(id);
            const guard = guards?.get(id);
            if (guard && (guard.contentHash !== contentHash ||
                (guard.offerState !== undefined && cardOfferState(outcome, contentHash) !== guard.offerState))) continue;
            if (outcome?.contentHash === contentHash && cardOutcomeStatus(outcome) !== "unfiled") continue;
            if (check) {
              try {
                const disposition = await check(card);
                if (disposition === "masked-only" || disposition === "unavailable") continue;
              } catch {
                continue;
              }
            }
            const { cardFailures } = ensureTopicState(state, namespace);
            const previous = cardFailures.get(id);
            const attempts = previous?.contentHash === contentHash ? previous.attempts + 1 : 1;
            cardFailures.set(id, { contentHash, code, attempts, failedAtMs: failedAtMs ??= now() });
            run.stateWritten = true;
          }
        };
      });
    },

    async list(tx, scope, query) {
      return port.read(tx, scope, async (getState) => {
        const namespace = writeNamespace(scope);
        const { level, projection } = query;
        const hosted = projection === "hosted";
        if (hosted && namespace !== null) throw new CoreError("capability_unavailable");
        if (level !== undefined && level !== "L1" && level !== "L2") throw new CoreError("invalid_input");
        const state = getState();
        const scoped = state.topics.get(namespace);
        const selection = { owner: tx.owner, namespace };
        const current = await deliveryCurrent(state, selection, scoped?.outcomes.keys() ?? []);
        const seek = hosted ? hostedTopicListPage(query, selection, level ?? null, state.indexRevision) : null;
        const cards = !hosted && flags.documentCards && scoped ? await visibleFiledCards(tx, state, selection, scoped) : null;
        /** @param {string} id @param {Outcome} outcome */
        const isVisible = (id, outcome) => current(id)?.revision === outcome.revision;
        const outcomes = hosted && scoped
          ? new Map([...scoped.outcomes].filter(([id, outcome]) => isVisible(id, outcome))) : scoped?.outcomes;
        const selected = [...(scoped?.topics.values() ?? [])].filter(row => !level || row.level === level);
        const { projected } = await visibleTitles(tx, state, selection, selected);
        const titles = new Map(projected.map(row => [row.id, row]));
        const rows = [];
        if (scoped && outcomes) {
          for (const row of selected) {
            const children = memberTopics(scoped, row);
            const members = visibleMembers(outcomes, children, hosted ? () => true : isVisible,
              hosted ? hostedNewestFirst : newestFirst);
            const cardCount = cards ? visibleMembers(scoped.cardOutcomes, children, (id) => cards.has(id)).length : 0;
            if (!members.length && !cardCount) continue;
            const header = /** @type {Topic} */ (titles.get(row.id));
            if (hosted) header.parentIds.sort(compareHostedTopicIds);
            rows.push({
              ...header, memberCount: members.length, newestMemberIds: members.slice(0, 3).map(({ id }) => id),
              ...(!hosted && flags.documentCards && { cardCount }),
            });
          }
        }
        return seek ? seek.seek(rows.sort(compareHostedTopics))
          : page(rows.sort(compareCatalogTopics), query, selection, "list", level ?? null, state.indexRevision);
      });
    },

    members,

    async forCard(tx, scope, cardId) {
      return port.read(tx, scope, async (getState) => {
        const namespace = writeNamespace(scope);
        validateCardId(cardId);
        const state = getState();
        const scoped = state.topics.get(namespace);
        const outcome = scoped?.cardOutcomes.get(cardId);
        if (!scoped || !outcome?.memberships.size) return [];
        const { current } = view(state, tx.owner, namespace);
        return await visibleCardAt(tx, state, { owner: tx.owner, namespace }, cardId, outcome.contentHash, current)
          ? cardTopics(scoped, outcome).map(({ id }) => id) : [];
      });
    },

    async forCards(tx, scope, cardIds) {
      return port.read(tx, scope, async (getState) => {
        const namespace = writeNamespace(scope);
        const selection = { owner: tx.owner, namespace };
        const ids = snapshotArray(cardIds, { strictKeys: true, maxLength: 100 });
        validateLimit(ids.length);
        ids.forEach(validateCardId);

        const state = getState();
        const scoped = state.topics.get(namespace);
        if (!scoped) return [];
        const { current } = view(state, tx.owner, namespace);
        const check = cardVisibilityForScope(tx, state, selection);
        const candidates = [...new Set(ids)].flatMap(id => {
          const outcome = scoped.cardOutcomes.get(id);
          return outcome ? cardTopics(scoped, outcome) : [];
        });
        const { projected } = await visibleTitles(tx, state, selection, [...new Set(candidates)]);
        const titles = new Map(projected.map(({ id, title }) => [id, title]));
        const rows = [];
        for (const cardId of new Set(ids)) {
          const outcome = scoped.cardOutcomes.get(cardId);
          if (!outcome || !await visibleCardAt(tx, state, selection, cardId, outcome.contentHash, current, check)) continue;
          const topics = cardTopics(scoped, outcome).map((stored) => ({ id: stored.id, title: titles.get(stored.id) ?? null }));
          rows.push({ cardId, topics });
        }
        return rows;
      });
    },

    async dropCard(tx, scope, cardId) {
      return port.write(tx, scope, "conditional", () => {
        const namespace = writeNamespace(scope);
        validateCardId(cardId);
        return (getState, markDirty, run) => {
          const state = getState();
          const card = state.documentCards.get(namespace)?.get(cardId)?.card;
          const dropped = dropCardMemberships(state, namespace, cardId);
          if (card) {
            const { cardOutcomes, cardFailures } = ensureTopicState(state, namespace);
            const before = cardOutcomes.get(cardId);
            if (before?.contentHash !== card.contentHash || before.status !== "dropped") {
              const unfiled = before?.contentHash === card.contentHash ? before.unfiled : undefined;
              cardOutcomes.set(cardId, { contentHash: card.contentHash, memberships: new Map(),
                status: "dropped", ...(unfiled && { unfiled }) });
              cardFailures.delete(cardId);
              run.stateWritten = true;
            }
          }
          if (dropped) markDirty();
          return { dropped };
        };
      });
    },

    async forMemory(tx, scope, memoryId) {
      return port.read(tx, scope, async (getState) => {
        const namespace = writeNamespace(scope);
        const state = getState();
        const outcome = state.topics.get(namespace)?.outcomes.get(memoryId);
        const current = await deliveryCurrent(state, { owner: tx.owner, namespace }, [memoryId]);
        return outcome && outcome.revision === current(memoryId)?.revision
          ? [...outcome.memberships.keys()].sort(compareUtf8) : [];
      });
    },

    async forMemories(tx, scope, memoryIds) {
      return port.read(tx, scope, async (getState) => {
        const namespace = writeNamespace(scope);
        const ids = snapshotArray(memoryIds, { strictKeys: true, maxLength: 100 });
        validateLimit(ids.length);
        ids.forEach(validateMemoryId);

        const state = getState();
        const scoped = state.topics.get(namespace);
        if (!scoped) return [];
        const current = await deliveryCurrent(state, { owner: tx.owner, namespace }, ids);
        const linked = new Set(ids.flatMap(id => [...(scoped.outcomes.get(id)?.memberships.keys() ?? [])]));
        const candidates = [...linked].flatMap(id => {
          const row = scoped.topics.get(id);
          return row?.level === "L1" ? [row] : [];
        });
        const { projected } = await visibleTitles(tx, state, { owner: tx.owner, namespace }, candidates);
        const titles = new Map(projected.map(({ id, title }) => [id, title]));
        return [...new Set(ids)].flatMap((memoryId) => {
          const outcome = scoped.outcomes.get(memoryId);
          if (!outcome || current(memoryId)?.revision !== outcome.revision) return [];
          const topics = [...outcome.memberships.keys()].sort(compareUtf8).flatMap(id => {
            const stored = scoped.topics.get(id);
            return stored?.level === "L1" ? [{ id, title: titles.get(id) ?? null }] : [];
          });
          return [{ memoryId, topics }];
        });
      });
    },

    async dropMemory(tx, scope, memoryId) {
      return port.write(tx, scope, "conditional", () => (getState, markDirty) => {
        const scoped = getState().topics.get(scope.namespace);
        const { dropped, retired } = dropMemoryPlacement(scoped, memoryId);
        if (dropped || retired) markDirty();
        return { dropped };
      });
    },
  };
}
