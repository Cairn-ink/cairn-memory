import {
  CoreError, REOFFERS, TOPIC_RETRYABLE_CODES, coalesceNewTopics, compareUtf8, hostedTopicListPage, hostedTopicMemberPage,
  isErrorCode, memoryGuards, placementOfferState, placementProposal, placementTopic, parseTitleCardSources, planTopicRegroup, uniqueTitleCardSources, titleKey, topicRegroupSnapshot, validHostedTopicId,
} from "../../core/src/index.mjs";
import { decodeCursor, encodeCursor, readUnfiledCursor, unfiledPage } from "../../core/src/retrieval/hosted-paging.mjs";
import { SUPPRESSION_DISTANCE } from "../../core/src/privacy/fact-match.mjs";
import { MAX_ISLANDS } from "../../core/src/topics/regroup-plan.mjs";
import { LIVE_CARD, nonempty, PERSONAL_CARD } from "./document-card-rows.mjs";
import { advanceIndex, CREATED_AT_US, memorySourceDenied, readCandidate, sourceAddressClientPredicates, timestampUs } from "./memory-rows.mjs";
import { createMaskedFactCheck, createRegroupReceiptCheck, hasMarkedCardFacts, MARKED_CARD_FACTS } from "./masked-judgment.mjs";
import { factVectorsJson } from "./memory-candidates.mjs";
import { confirmedFacts, readVisibility, ROW_CHECKS } from "./memory-visibility.mjs";
import { createRegroupMaskReads, regroupMaskKeys } from "./regroup-mask-cache.mjs";
import { requireLiveRun, runOperation } from "./uow.mjs";

/** @import { NewPlacementTopic, PlacementProposal } from "../../core/src/index.mjs" */
/** @import { CardPlacementProposal, HostedTopicMemberPage, HostedTopicPage, HostedTopicReads, Scope, Topic, TopicCardPlacementGuard, TopicMemberPage, TopicPage, TopicRegroupSnapshot, TopicRegroupStore, TopicStore, TopicTitleSource, TopicTitleCardSource, Tx } from "../../core/src/ports/index.d.ts" */
/** @import { FactMatchPolicy, StoredFact } from "../../core/src/index.mjs" */
/** @import { Run } from "./uow.mjs" */
/** @import { Links } from "./document-card-rows.mjs" */
/** @typedef {import("./driver.mjs").Connection["query"]} Query */
/** @typedef {Pick<Required<TopicStore>, "pending" | "catalog" | "indexRevision" | "applyPlacement" | "markFailed" |
 * "list" | "members" | "forMemory" | "forMemories" | "dropMemory" | "prepareRegroupMasks"> & HostedTopicReads & TopicRegroupStore} MemoryPlacement */
/** @typedef {TopicStore & MemoryPlacement} Placement */
/** @typedef {PlacementProposal["items"][number] | CardPlacementProposal["items"][number]} PlacementItem */

const BATCH_LIMIT = 5;
const TITLE_SOURCE_BATCH = 200;
const TITLE_RECEIPT_PAGE = 512;
const PAGE_ROWS = 128;
// For rows without vectors, which take about a kilobyte each.
const ACCOUNT_ROWS = 2048;
// One statement's share of the forgotten vectors, about a megabyte of text.
const FORGOTTEN_VECTORS = 64;
// A margin over the matcher's distance, because PostgreSQL adds up single-precision numbers.
const NEAR_FORGOTTEN_DISTANCE = SUPPRESSION_DISTANCE + 0.001;

const currentPlacementJoin = `
  LEFT JOIN memory_placements p ON p.user_id = m.user_id AND p.memory_id = m.id
    AND p.memory_revision = m.revision`;
// Filter an owner's memberships by a member ID array once, before any join, behind an OFFSET 0 fence.
// Without statistics the planner otherwise nests the array inside a per-member index lookup: with ANY
// on m.id, PostgreSQL 16 scanned the owner's (user_id, created_at, id) range once per member; with ANY on
// mt.memory_id, PostgreSQL 17 walked the whole array once per member. memories.id then stays a single
// primary-key lookup per membership.
/** @param {string} ids placeholder of a text[] parameter */
const memberTopicsIn = ids => `(SELECT * FROM memory_topics WHERE user_id = $1 AND memory_id = ANY(${ids}::text[])
    OFFSET 0) mt`;
const currentMemberJoin = `JOIN memories m ON m.user_id = mt.user_id AND m.id = mt.memory_id
    AND m.revision = mt.memory_revision
  JOIN memory_placements p ON p.user_id = m.user_id AND p.memory_id = m.id
    AND p.memory_revision = m.revision AND p.status = 'filed'`;
const currentCardPlacementJoin = `LEFT JOIN card_placements p ON
  (p.user_id, p.card_id, p.content_hash) = (c.user_id, c.id, c.content_hash)`;
const currentCardMemberJoin = `JOIN card_placements p ON
  (p.user_id, p.card_id, p.content_hash) = (ct.user_id, ct.card_id, ct.content_hash) AND p.status = 'filed'
  JOIN document_cards c ON (c.user_id, c.id, c.content_hash) = (ct.user_id, ct.card_id, ct.content_hash)
    AND c.scope_id = c.user_id AND ${LIVE_CARD}`;

// Card rows count completed unfiled attempts. Tagged memory rows count
// remaining offers. A provider failure keeps its own count and error in code,
// and its cooldown in placed_at.
/** @param {string} alias */
const unfiledFailureAttempts = (alias, part = 1) => `CASE split_part(${alias}.code, ':', ${part})
  WHEN '1' THEN 1 WHEN '2' THEN 2 WHEN '3' THEN 3 ELSE 0 END`;
const memoryReofferCode = "unfiled";
/** @param {string} alias */
const hasMemoryReoffer = alias => `(${alias}.status = 'unfiled' AND ${alias}.attempts > 0
  AND split_part(${alias}.code, ':', 1) = '${memoryReofferCode}')`;
const memoryReoffers = `CASE WHEN ${hasMemoryReoffer("p")} THEN p.attempts ELSE 0 END AS reoffers`;

/** @param {{ status: string | null, reoffers: number }} row */
function memoryOfferState({ status, reoffers }) {
  return status === "filed" || status === "unfiled" ? reoffers : null;
}

/** @param {{ status: string | null, attempts: number | null }} [row] */
function cardOfferState(row) {
  if (!row?.status || row.status === "failed") return null;
  if (row.status === "unfiled") return row.attempts;
}

// Restrict SQL to current personal rows. Suppression is evaluated by MemoryStore's matcher.
/** @param {string} alias */
const currentMemory = (alias) => `${alias}.currentness = 'current' AND ${alias}.core_namespace IS NULL
  AND NOT EXISTS (SELECT 1 FROM memory_forget_log f WHERE f.user_id = ${alias}.user_id AND f.memory_id = ${alias}.id)`;

const unfiledMemory = `EXISTS (
    SELECT 1 FROM memory_placements p
    WHERE (p.user_id, p.memory_id, p.memory_revision) = (m.user_id, m.id, m.revision)
      AND p.status IN ('unfiled', 'filed')
  ) AND NOT EXISTS (
    SELECT 1 FROM memory_topics mt JOIN topics t ON (t.user_id, t.id) = (mt.user_id, mt.topic_id)
    WHERE (mt.user_id, mt.memory_id, mt.memory_revision) = (m.user_id, m.id, m.revision) AND t.level = 1
  )`;
const unfiledCreatedAtUs = `COALESCE(m.core_created_at_ms::numeric * 1000, ${CREATED_AT_US})`;
const hostedTopicFactCtes = `identity_facts AS (
    SELECT id COLLATE "C" AS id, through_revision FROM jsonb_to_recordset($3::jsonb) AS f(id text, through_revision bigint)
  ), plain_sessions AS (
    SELECT DISTINCT client COLLATE "C" AS client, session_id COLLATE "C" AS session_id
    FROM jsonb_to_recordset($4::jsonb) AS f(client text, session_id text)
  ), receipt_suppression AS MATERIALIZED (
    SELECT r.memory_id, bool_or(r.client = '' OR s.client IS NOT NULL OR
      (r.session_id = '' AND r.client IN (SELECT client FROM plain_sessions))) AS hidden
    FROM core_memory_receipts r LEFT JOIN plain_sessions s ON (s.client, s.session_id) = (r.client, r.session_id)
    WHERE r.user_id = $1 AND r.forgotten_at IS NULL AND EXISTS (SELECT 1 FROM plain_sessions)
    GROUP BY r.memory_id
  )`;
const hostedTopicReceiptJoin = "LEFT JOIN receipt_suppression rs ON rs.memory_id = m.id";
// Receipt sources replace the memory's source when present. Empty source values
// that the core matcher deems ineligible also hide the memory.
const passesHostedTopicFacts = `(m.id <> '' OR NOT EXISTS (SELECT 1 FROM identity_facts)) AND NOT EXISTS (
    SELECT 1 FROM identity_facts f WHERE f.id = m.id AND (f.through_revision IS NULL OR m.revision <= f.through_revision)
  ) AND NOT COALESCE(rs.hidden,
    m.source_client IS NOT NULL AND m.source_session_id IS NOT NULL AND (
      (m.source_client, m.source_session_id) IN (SELECT client, session_id FROM plain_sessions)
      OR (m.source_session_id = '' AND m.source_client IN (SELECT client FROM plain_sessions))
      OR (m.source_client = '' AND EXISTS (SELECT 1 FROM plain_sessions))
    )
  ) AND NOT ${memorySourceDenied("m")}
    AND NOT EXISTS (SELECT 1 FROM unnest($2::text[]) AS hidden(id) WHERE hidden.id = m.id)`;

/** @param {string} visibleSources @param {string} [cardProofs] @param {boolean} [byTopic] */
const visibleTopicTitle = (visibleSources, cardProofs, byTopic) => `CASE WHEN ${cardProofs ? `t.id = ANY(${cardProofs}::text[]) AND ` : ""}${byTopic ?
  `t.id = ANY(${visibleSources}::text[])` : `EXISTS (
    SELECT 1 FROM topic_title_sources s WHERE s.user_id = t.user_id AND s.topic_id = t.id
  ) AND NOT EXISTS (
    SELECT 1 FROM topic_title_sources s
    LEFT JOIN memories source ON source.user_id = s.user_id AND source.id = s.memory_id
      AND source.revision = s.memory_revision AND ${currentMemory("source")} AND source.id = ANY(${visibleSources}::text[])
    WHERE s.user_id = t.user_id AND s.topic_id = t.id AND source.id IS NULL
  )`} THEN t.title END`;
/** @param {string} visibleSources @param {string | undefined} cardProofs @param {boolean} [hosted] @param {boolean} [byTopic] */
const topicColumns = (visibleSources, cardProofs, hosted = false, byTopic = false) =>
  `t.id, t.level, ${visibleTopicTitle(visibleSources, cardProofs, byTopic)} AS title,
  ARRAY(SELECT e.parent_id FROM topic_edges e
    JOIN topics parent ON parent.user_id = e.user_id AND parent.id = e.parent_id AND parent.level = 2
    WHERE e.user_id = t.user_id AND e.child_id = t.id AND t.level = 1
    ORDER BY e.parent_id${hosted ? "" : ' COLLATE "C"'}) AS parent_ids`;
const topicOrder = `level, coalesce(title, '') COLLATE "C", id COLLATE "C"`;
const newestFirst = `placed_at DESC, memory_id COLLATE "C" DESC`;
// The hosted SELECT, window and seek predicate all use the column's default collation.
const hostedNewestFirst = "placed_at DESC, memory_id DESC";
const mixedNewestFirst = `placed_at DESC, member_id COLLATE "C" DESC, member_kind COLLATE "C" DESC`;
const titleReceiptClients = sourceAddressClientPredicates("r.client", "receipt.client", "r.session_id").join(" OR ");

/** @typedef {Awaited<ReturnType<typeof readVisibility>>} Visibility */

/** @param {Visibility} visibility @param {string} owner @param {any[]} rows @param {ReadonlySet<string>} [vectorHidden] */
async function visibleRows(visibility, owner, rows, vectorHidden) {
  const checked = await visibility.check(rows.map((row) => readCandidate(row, owner)));
  return rows.filter((row, index) => !checked[index].hidden && !vectorHidden?.has(row.id));
}

/** Each forgotten vector once. One forget can be stored as two records, and what an exemption time lets through is decided later.
 * @param {ReturnType<Visibility["selectedFacts"]>} facts */
function forgottenVectors(facts) {
  /** @type {Map<string, (readonly number[])[]>} */
  const seen = new Map();
  return facts.filter(({ fact }) => {
    if (fact.kind !== "text" || fact.mode !== "full" || fact.text.embedding == null) return false;
    const { embedding } = fact.text;
    const start = embedding.slice(0, 4).join();
    const alike = seen.get(start) ?? [];
    if (alike.some(other => other.length === embedding.length && other.every((value, index) => value === embedding[index]))) return false;
    seen.set(start, [...alike, embedding]);
    return true;
  });
}

/** Prepare a read that checks many memories. Their vectors do not fit in a small host's memory, so the database picks
 * the memories whose vectors could match a forgotten one, and the matcher decides on those. The other rows then need
 * no vector. The memories' own vectors are loaded instead when they are few, or fewer than the forgotten ones.
 * @param {Query} query @param {string} owner @param {Visibility} visibility @param {boolean} textMarks
 * @param {string} [filter] @param {readonly unknown[]} [params] What the filter reads, from $2 on. */
async function accountEvidence(query, owner, visibility, textMarks, filter = "true", params = []) {
  /** @type {Set<string>} */
  const vectorHidden = new Set();
  const withVectors = visibility.candidateColumns([null], { textMarks });
  const columns = visibility.candidateColumns([null], { textMarks, skipEmbedding: true });
  if (columns === withVectors) return { columns, vectorHidden };
  const forgotten = forgottenVectors(visibility.selectedFacts([null]));
  const few = Math.max(PAGE_ROWS, forgotten.length);
  const memories = `m.user_id = $1 AND ${currentMemory("m")} AND ${filter}`;
  const { rows: [{ many }] } = await query(`SELECT count(*) > ${few} AS many FROM (
    SELECT 1 FROM memories m WHERE ${memories} LIMIT ${few + 1}) found`, [owner, ...params]);
  if (!many) return { columns: withVectors, vectorHidden };
  /** @type {Set<string>} */
  const near = new Set();
  for (let start = 0; start < forgotten.length; start += FORGOTTEN_VECTORS) {
    // The cast reads each stored vector once. The operator alone would read it again for every forgotten one.
    const { rows } = await query(`WITH forgotten AS MATERIALIZED (
        SELECT embedding FROM jsonb_to_recordset($${params.length + 2}::jsonb) AS f(embedding vector(1536))
      )
      SELECT m.id FROM memories m CROSS JOIN LATERAL (SELECT m.embedding::real[]::vector AS embedding OFFSET 0) v
      WHERE ${memories} AND m.embedding IS NOT NULL
        AND EXISTS (SELECT 1 FROM forgotten f WHERE f.embedding IS NULL
          OR (NULLIF(v.embedding <=> f.embedding, 'NaN'::float8) > ${NEAR_FORGOTTEN_DISTANCE}) IS NOT TRUE)`,
    [owner, ...params, factVectorsJson(forgotten.slice(start, start + FORGOTTEN_VECTORS))]);
    for (const { id } of rows) near.add(id);
  }
  const ids = [...near];
  for (let start = 0; start < ids.length; start += PAGE_ROWS) {
    const { rows } = await query(`SELECT ${withVectors} FROM memories m WHERE m.user_id = $1 AND m.id = ANY($2::text[])`,
      [owner, ids.slice(start, start + PAGE_ROWS)]);
    const visible = new Set((await visibleRows(visibility, owner, rows)).map(({ id }) => id));
    for (const { id } of rows) if (!visible.has(id)) vectorHidden.add(id);
  }
  return { columns, vectorHidden };
}

/** @param {Query} query @param {string} owner @param {Pick<Visibility, "check">} visibility
 * @param {Awaited<ReturnType<typeof accountEvidence>>} evidence @param {string} filter */
async function hiddenPersonalMemories(query, owner, visibility, { columns, vectorHidden }, filter) {
  const hidden = [];
  let after = null;
  // The shared matcher handles keyed digests and host session hash policies.
  // Only evidence required by the live facts leaves SQL, with receipt reads batched too.
  while (true) {
    const { rows } = await query(`SELECT ${columns} FROM memories m
      WHERE m.user_id = $1 AND ${currentMemory("m")} AND ${filter}
        AND ($2::text IS NULL OR m.id COLLATE "C" > $2)
      ORDER BY m.id COLLATE "C" LIMIT $3`, [owner, after, ACCOUNT_ROWS]);
    const checked = await visibility.check(rows.map(row => readCandidate(row, owner)));
    for (const [i, entry] of checked.entries()) {
      if (entry.hidden || vectorHidden.has(rows[i].id)) hidden.push(rows[i].id);
    }
    if (rows.length < ACCOUNT_ROWS) return hidden;
    after = rows.at(-1).id;
  }
}

/** The IDs of every visible filed memory.
 * @param {Query} query @param {string} owner @param {Visibility} visibility @param {boolean} textMarks */
async function visibleFiledMemories(query, owner, visibility, textMarks) {
  const { columns, vectorHidden } = await accountEvidence(query, owner, visibility, textMarks);
  /** @type {string[]} */
  const ids = [];
  let after = null;
  while (true) {
    const { rows } = await query(`
      SELECT ${columns} FROM memories m ${currentPlacementJoin}
      WHERE m.user_id = $1 AND ${currentMemory("m")} AND p.status = 'filed'
        AND ($2::text IS NULL OR m.id COLLATE "C" > $2)
        AND EXISTS (SELECT 1 FROM memory_topics mt WHERE mt.user_id = m.user_id
          AND mt.memory_id = m.id AND mt.memory_revision = m.revision)
      ORDER BY m.id COLLATE "C" LIMIT $3`, [owner, after, ACCOUNT_ROWS]);
    for (const { id } of await visibleRows(visibility, owner, rows, vectorHidden)) ids.push(id);
    if (rows.length < ACCOUNT_ROWS) return ids;
    after = rows.at(-1).id;
  }
}

/** @param {Query} query @param {string} owner @param {Visibility} visibility @param {boolean} unfiledOnly @param {boolean} textMarks */
async function hostedTopicFactParams(query, owner, visibility, unfiledOnly, textMarks) {
  const identities = [];
  const sessions = [];
  /** @type {Set<StoredFact>} */
  const residual = new Set();
  // readVisibility has validated the stored owner facts, including live legacy rows.
  for (const stored of visibility.selectedFacts([null])) {
    const { fact } = stored;
    if (fact.kind === "identity") {
      identities.push({ id: fact.memoryId, through_revision: fact.throughRevision ?? null });
    } else if (fact.kind === "session" && "sessionId" in fact.session) {
      if (!stored.rawOnly) sessions.push({ client: fact.session.client, session_id: fact.session.sessionId });
    } else {
      residual.add(stored);
    }
  }
  const filter = unfiledOnly ? unfiledMemory : "true";
  const hidden = residual.size ? await hiddenPersonalMemories(query, owner, visibility.restrictTo(residual),
    await accountEvidence(query, owner, visibility, textMarks, filter), filter) : [];
  return [owner, hidden, JSON.stringify(identities), JSON.stringify(sessions)];
}

/**
 * Refill by the last SQL candidate, including when an entire batch was hidden.
 * Public member offsets count only visible rows.
 * @param {(after: any, size: number) => Promise<{rows: any[]}>} load
 * @param {(rows: any[]) => Promise<any[]>} filter
 * @param {number} [limit] @param {number} [skip] @param {any} [after]
 */
async function filteredPage(load, filter, limit = Infinity, skip = 0, after = null) {
  const items = [];
  while (items.length < limit) {
    const size = Math.min(PAGE_ROWS, Math.max(16, skip + limit - items.length));
    const { rows } = await load(after, size);
    const visible = await filter(rows);
    items.push(...visible.slice(skip, skip + limit - items.length));
    skip = Math.max(0, skip - visible.length);
    if (rows.length < size) break;
    after = rows.at(-1);
  }
  return items;
}

/** @param {Visibility} visibility @param {string} owner @param {Parameters<typeof filteredPage>[0]} load
 * @param {number} [limit] @param {number} [skip] @param {any} [after] */
function visiblePage(visibility, owner, load, limit, skip, after) {
  return filteredPage(load, rows => visibleRows(visibility, owner, rows), limit, skip, after);
}

const titleSource = `EXISTS (SELECT 1 FROM topic_title_sources s
        WHERE s.user_id = m.user_id AND s.memory_id = m.id AND s.memory_revision = m.revision
          AND ($2::text[] IS NULL OR s.topic_id = ANY($2)))`;

/** @param {Query} query @param {string} owner @param {Visibility} visibility @param {boolean} textMarks @param {string[] | null} [topicIds] */
async function visibleTitleSources(query, owner, visibility, textMarks, topicIds = null) {
  const { columns, vectorHidden } = await accountEvidence(query, owner, visibility, textMarks, titleSource, [topicIds]);
  const { rows } = await query(`
    SELECT ${columns} FROM memories m
    WHERE m.user_id = $1 AND ${currentMemory("m")}
      AND ${titleSource}`, [owner, topicIds]);
  return (await visibleRows(visibility, owner, rows, vectorHidden)).map(({ id }) => id);
}

/** The read-only transaction can reuse the same title-source proof for every catalog page.
 * @param {Query} query @param {string} owner @param {Visibility} visibility
 * @param {(ids: string[]) => Promise<string[]>} maskSources @param {boolean} textMarks */
async function visibleTitleTopics(query, owner, visibility, maskSources, textMarks) {
  const pendingDenials = `EXISTS (SELECT 1 FROM core_forgotten_sources WHERE user_id = $1) AND ${memorySourceDenied("m")}`;
  if (!visibility.selectedFacts([null]).length) {
    const { rows } = await query(`SELECT s.topic_id FROM topic_title_sources s
      LEFT JOIN memories m ON m.user_id = s.user_id AND m.id = s.memory_id AND m.revision = s.memory_revision
        AND ${currentMemory("m")} AND NOT (${pendingDenials})
      WHERE s.user_id = $1 GROUP BY s.topic_id HAVING bool_and(m.id IS NOT NULL)`, [owner]);
    return rows.map(({ topic_id }) => topic_id);
  }
  const { columns, vectorHidden } = await accountEvidence(query, owner, visibility, textMarks, titleSource, [null]);
  const { rows } = await query(`SELECT s.topic_id, candidate.* FROM topic_title_sources s
    LEFT JOIN (
      SELECT ${columns} FROM memories m WHERE m.user_id = $1 AND ${currentMemory("m")}
        AND NOT (${pendingDenials})
    ) candidate ON candidate.id = s.memory_id AND candidate.revision = s.memory_revision
    WHERE s.user_id = $1`, [owner]);
  const entries = new Map();
  for (const row of rows) if (row.id !== null && !entries.has(row.id)) entries.set(row.id, readCandidate(row, owner));
  const hidden = new Set((await visibility.check([...entries.values()], false, new Set()))
    .filter(({ hidden, memory }) => hidden || vectorHidden.has(memory.id)).map(({ memory }) => memory.id));
  const visible = new Set(await maskSources([...entries.keys()].filter(id => !hidden.has(id))));
  const approved = new Set(), blocked = new Set();
  for (const { topic_id, id } of rows) {
    if (!visible.has(id)) blocked.add(topic_id);
    else approved.add(topic_id);
  }
  return [...approved].filter(id => !blocked.has(id));
}

/** @param {TopicRegroupSnapshot} snapshot @returns {NonNullable<TopicRegroupSnapshot["modeBasis"]>} */
function regroupModeBasis({ islands, topics }) {
  return {
    islands: islands.map(({ id, title }) => ({ id, named: title !== null })),
    topics: topics.map(({ id, title, parentIds, members }) => ({ id, named: title !== null, parentIds, members })),
  };
}

/** Keep the stored state of islands and topics protected from regroup.
 * @param {TopicRegroupSnapshot} snapshot
 * @param {ReturnType<typeof planTopicRegroup>} plan
 * @param {ReadonlySet<string>} frozen
 * @param {ReadonlySet<string>} protectedTopics
 * @param {ReadonlyMap<string, string>} storedKeys
 * @param {ReadonlySet<string>} delivered */
function regroupWrites(snapshot, plan, frozen, protectedTopics, storedKeys, delivered) {
  const filteredTitles = plan.titles.map(title => ({
    ...title, sources: title.sources.filter(({ memoryId }) => delivered.has(memoryId)),
  }));
  if (!frozen.size && !protectedTopics.size) return { ...plan, titles: filteredTitles };

  const hiddenKeys = new Set([...frozen].map(id => storedKeys.get(id)));
  if (filteredTitles.some(({ title }) => hiddenKeys.has(titleKey(title)))) throw new CoreError("moc_title_conflict");

  const originalParents = new Map(snapshot.topics.map(({ id, parentIds }) => [id, parentIds]));
  const stored = Math.max(snapshot.islands.length, snapshot.modeBasis?.islands.length ?? 0);
  const maxIslands = Math.max(MAX_ISLANDS, stored);
  const droppedTitles = new Set(frozen);
  let assignments = plan.assignments.filter(({ id, parentIds }) => {
    if (protectedTopics.has(id)) return false;
    const before = originalParents.get(id) ?? [];
    // Skip the move as a unit when it would add or remove a frozen parent.
    return before.every(parent => !frozen.has(parent) || parentIds.includes(parent)) &&
      parentIds.every(parent => !frozen.has(parent) || before.includes(parent));
  });
  while (true) {
    const proposedParents = new Map(assignments.map(({ id, parentIds }) => [id, parentIds]));
    const inUse = new Set([...originalParents].flatMap(([id, parents]) => proposedParents.get(id) ?? parents));
    // Dropping a move can leave a child using a parent the planner meant to delete.
    const deleted = plan.deleted.filter(id => !frozen.has(id) && !inUse.has(id));
    const titles = filteredTitles.filter(({ id, create }) => !droppedTitles.has(id) && (!create || inUse.has(id)));
    const retained = new Set([...droppedTitles, ...plan.deleted.filter(id => !deleted.includes(id))]);
    const keys = new Set([...retained].map(id => storedKeys.get(id)));
    const creates = titles.filter(({ create }) => create);
    const available = Math.max(0, maxIslands - stored + deleted.length);
    const conflicts = new Set(titles.filter(({ title }) => keys.has(titleKey(title))));
    const blocked = [...conflicts, ...creates.filter(title => !conflicts.has(title)).slice(available)];
    if (!blocked.length) {
      return { titles, assignments, deleted, counts: {
        topicsChanged: assignments.length,
        islandsCreated: creates.length,
        islandsRenamed: titles.length - creates.length,
        islandsDeleted: deleted.length,
      } };
    }
    // Preserve reserved title keys and the island cap when an existing parent must stay.
    const blockedCreates = new Set(blocked.filter(({ create }) => create).map(({ id }) => id));
    for (const { id } of blocked) droppedTitles.add(id);
    assignments = assignments.filter(({ parentIds }) => parentIds.every(parent => !blockedCreates.has(parent)));
  }
}

/** @param {unknown} value @returns {value is string} */
function sqlText(value) {
  return typeof value === "string" && !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
}

/** @param {Tx} tx @param {Scope} scope @param {boolean} [write] */
function personalOwner(tx, scope, write) {
  const owner = scope?.owner;
  const namespace = scope?.namespace;
  if (namespace != null) throw new CoreError("capability_unavailable");
  requireLiveRun(tx, write);
  if (owner !== tx.owner) throw new CoreError("internal_error");
  if (namespace !== null) throw new CoreError("invalid_input");
  return owner;
}

/**
 * Snapshot dense arrays without calling custom iterators or element getters.
 * @template T @param {readonly T[]} values @param {number} [max] @param {boolean} [strict] @returns {T[]}
 */
function snapshotArray(values, max = 0xffff_ffff, strict = true) {
  try {
    if (!Array.isArray(values)) throw new CoreError("invalid_input");
    const length = Object.getOwnPropertyDescriptor(values, "length")?.value;
    const keys = new Set(Reflect.ownKeys(values));
    if (!strict) keys.delete(Symbol.iterator);
    if (!Number.isSafeInteger(length) || length < 0 || length > max || values.length !== length ||
        !keys.delete("length") || keys.size !== length) throw new CoreError("invalid_input");
    const copy = [];
    for (let i = 0; i < length; i++) {
      const field = Object.getOwnPropertyDescriptor(values, i);
      if (!keys.has(String(i)) || !(i in values) || !field || !Object.hasOwn(field, "value") ||
          (strict && !field.enumerable) || !Object.is(field.value, values[i])) throw new CoreError("invalid_input");
      copy.push(field.value);
    }
    return copy;
  } catch {
    throw new CoreError("invalid_input");
  }
}

/** @template T @param {T} value @param {string[]} allowed */
function placementFields(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowed.includes(key))) throw new CoreError("invalid_input");
  return value;
}

/** @param {NewPlacementTopic} input */
function snapshotNewTopic(input) {
  const { title, parentL2Ids, newL2Title } = placementFields(input, ["title", "parentL2Ids", "newL2Title"]);
  return { title, parentL2Ids: snapshotArray(parentL2Ids, 3), newL2Title };
}

/** @param {PlacementProposal} proposal */
function snapshotProposal(proposal) {
  const { items } = placementFields(proposal, ["items"]);
  return placementProposal({ items: snapshotArray(items, BATCH_LIMIT).map((item) => {
    const { memoryId, parentIds, newL1 } = placementFields(item, ["memoryId", "parentIds", "newL1"]);
    const parents = snapshotArray(parentIds, 3);
    if (newL1 === undefined) return { memoryId, parentIds: parents };
    return { memoryId, parentIds: parents, newL1: snapshotNewTopic(newL1) };
  }) }, undefined, BATCH_LIMIT);
}

/** @param {number} limit @param {number} [max] */
function validateLimit(limit, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw new CoreError("invalid_input");
}

/** @param {Query} query @param {string} owner @param {Run} run */
async function readIndexRevision(query, owner, run) {
  // The owner lock keeps the hosted counter stable while this run uses its recorded core revision.
  const { rows: [row] } = await query(`
    SELECT (COALESCE((SELECT revision FROM topic_index_state WHERE user_id = $1), 0) +
      COALESCE($2::bigint, (SELECT index_revision FROM core_owner_state WHERE user_id = $1), 0))::text AS revision`,
    [owner, run.indexStart?.toString() ?? null]);
  const revision = Number(BigInt(row.revision));
  if (!Number.isSafeInteger(revision) || revision < 0) throw new CoreError("internal_error");
  return revision;
}

/** @param {Query} query @param {string} owner */
async function cardVisibilityStamp(query, owner) {
  const { rows: [row] } = await query(`SELECT jsonb_build_array(index_revision, fact_epoch)::text AS stamp
    FROM core_owner_state WHERE user_id = $1`, [owner]);
  return row?.stamp;
}

/**
 * @param {Query} query @param {string} owner @param {string} view @param {string | null} filter
 * @param {number} limit @param {string | null} cursor @param {Run} run
 */
async function readPage(query, owner, view, filter, limit, cursor, run) {
  const indexRevision = await readIndexRevision(query, owner, run);
  let offset = 0;
  if (cursor !== null) {
    const decoded = decodeCursor(cursor);
    if (!Array.isArray(decoded) || encodeCursor(decoded) !== cursor || decoded.length !== 6 ||
        decoded[0] !== view || decoded[1] !== owner || decoded[2] !== null || decoded[3] !== filter ||
        !Number.isSafeInteger(decoded[4]) || decoded[4] < 0 ||
        !Number.isSafeInteger(decoded[5]) || decoded[5] < 1) throw new CoreError("invalid_cursor");
    if (decoded[4] !== indexRevision) throw new CoreError("cursor_stale");
    offset = decoded[5];
  }
  return {
    indexRevision, offset,
    /** @template T @param {T[]} rows */
    slice(rows) {
      return {
        items: rows.slice(0, limit),
        nextCursor: rows.length <= limit ? null : encodeCursor([view, owner, null, filter, indexRevision, offset + limit]),
      };
    },
  };
}

/** @param {{id: string, level: 1 | 2, title: string | null, parent_ids: string[]}} row @returns {Topic} */
function toTopic(row) {
  return { id: row.id, level: row.level === 1 ? "L1" : "L2", title: row.title, parentIds: row.parent_ids };
}

/** @param {Query} query @param {string} owner @param {PlacementItem[]} items */
async function checkReferences(query, owner, items) {
  const ids = items.flatMap(({ parentIds, newL1 }) => [...parentIds, ...(newL1?.parentL2Ids ?? [])]);
  if (!ids.length) return;
  const { rows } = await query(`
    SELECT id, level FROM topics WHERE user_id = $1 AND id = ANY($2::text[])`,
  [owner, ids]);
  const found = new Map(rows.map(({ id, level }) => [id, level]));
  /** @param {string} id @param {number} level @param {"revision_conflict"} [code] */
  function assertParent(id, level, code) {
    if (!found.has(id)) throw new CoreError(code ?? "not_found");
    if (found.get(id) !== level) throw new CoreError(code ?? "invalid_ref");
  }
  if (!("cardId" in items[0])) {
    for (const { parentIds } of items) for (const id of parentIds) assertParent(id, 1);
    for (const { newL1 } of items) for (const id of newL1?.parentL2Ids ?? []) assertParent(id, 2);
    return;
  }
  for (const item of items) {
    for (const id of item.parentIds) assertParent(id, 1, "revision_conflict");
    for (const id of item.newL1?.parentL2Ids ?? []) assertParent(id, 2);
  }
}

/**
 * @param {Query} query @param {string} owner @param {Topic & { title: string }} topic
 * @param {string[]} ids @param {number[]} revisions @param {TopicTitleCardSource[]} [cardSources]
 */
async function insertTopic(query, owner, topic, ids, revisions, cardSources = []) {
  await query(`
    INSERT INTO topics (user_id, id, level, title, title_key) VALUES ($1, $2, $3, $4, $5)`,
  [owner, topic.id, topic.level === "L1" ? 1 : 2, topic.title, titleKey(topic.title)]);
  await writeCardProvenance(query, owner, topic.id, cardSources);
  if (ids.length) await query(`
    INSERT INTO topic_title_sources (user_id, topic_id, memory_id, memory_revision)
    SELECT $1, $2, memory_id, revision FROM unnest($3::text[], $4::integer[]) AS batch(memory_id, revision)`,
  [owner, topic.id, ids, revisions]);
  if (topic.parentIds.length) {
    await query(`
      INSERT INTO topic_edges (user_id, parent_id, child_id)
      SELECT $1, parent, $2 FROM unnest($3::text[]) AS edge(parent)`,
    [owner, topic.id, topic.parentIds]);
  }
}

/** @param {Query} query @param {string} owner @param {string} id @param {TopicTitleCardSource[]} sources */
async function writeCardProvenance(query, owner, id, sources) {
  await query(`INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources) VALUES ($1, $2, $3)
    ON CONFLICT (user_id, topic_id) DO UPDATE SET card_sources = EXCLUDED.card_sources, retired = false`,
  [owner, id, JSON.stringify(sources)]);
}

const certifyTitleWrites = "SET LOCAL cairn.topic_title_proof = 'on'";

/** @param {Topic["level"]} level @param {string} title @param {string[]} [parentIds] */
function newTopic(level, title, parentIds = []) {
  return { id: crypto.randomUUID(), level, title, parentIds };
}

/** @param {Query} query @param {string} owner @param {PlacementItem[]} items
 * @param {ReadonlyMap<string, number>} sources @param {TopicTitleCardSource[]} [cardSources] */
async function createTopics(query, owner, items, sources, cardSources = []) {
  await checkReferences(query, owner, items);
  const { newL1, newL2 } = coalesceNewTopics(items);
  if (newL1.size) {
    const { rows: conflicts } = await query(`
      SELECT 1 FROM topics WHERE user_id = $1 AND
        ((level = 1 AND title_key = ANY($2::text[])) OR (level = 2 AND title_key = ANY($3::text[])))
      LIMIT 1`, [owner, [...newL1.keys()], [...newL2.keys()]]);
    if (conflicts.length) throw new CoreError("moc_title_conflict");
  }

  const parents = new Map([...newL2].map(([key, { title }]) => [key, newTopic("L2", title)]));
  const children = new Map([...newL1].map(([key, plan]) => [key, newTopic("L1", plan.title, [
    ...plan.parentL2Ids, ...[...plan.newParentKeys].map(key => /** @type {Topic} */ (parents.get(key)).id),
  ].sort(compareUtf8))]));
  const createdTopics = [...parents.values(), ...children.values()];
  const ids = [...sources.keys()];
  const revisions = [...sources.values()];
  if (createdTopics.length) await query(certifyTitleWrites);
  for (const topic of createdTopics) await insertTopic(query, owner, topic, ids, revisions, cardSources);
  return {
    createdTopics,
    /** @param {Pick<PlacementItem, "parentIds" | "newL1">} item */
    topicIds({ parentIds, newL1 }) {
      return newL1 ? [...parentIds, /** @type {Topic} */ (children.get(titleKey(newL1.title))).id] : parentIds;
    },
  };
}

/**
 * @param {Query} query @param {string} owner @param {string} id @param {number} revision
 * @param {string[]} topicIds @param {string[]} retained @param {number} reoffers @param {() => Date} placementTime
 */
async function replaceMemberships(query, owner, id, revision, topicIds, retained, reoffers, placementTime) {
  await query(`
    INSERT INTO memory_placements (user_id, memory_id, memory_revision, status, attempts, code)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (user_id, memory_id) DO UPDATE SET memory_revision = EXCLUDED.memory_revision,
      status = EXCLUDED.status, attempts = EXCLUDED.attempts,
      code = CASE WHEN EXCLUDED.attempts > 0 AND memory_placements.memory_revision = EXCLUDED.memory_revision
        THEN CASE WHEN memory_placements.status = 'failed' AND memory_placements.code IS NOT NULL
          THEN EXCLUDED.code || ':' || memory_placements.attempts::text || ':' || memory_placements.code
          WHEN ${hasMemoryReoffer("memory_placements")} THEN memory_placements.code ELSE EXCLUDED.code END
        ELSE EXCLUDED.code END,
      placed_at = CASE WHEN EXCLUDED.attempts > 0 AND memory_placements.memory_revision = EXCLUDED.memory_revision
        THEN memory_placements.placed_at ELSE EXCLUDED.placed_at END`,
  [owner, id, revision, topicIds.length ? "filed" : "unfiled", reoffers, reoffers ? memoryReofferCode : null]);
  await query(`DELETE FROM memory_topics WHERE user_id = $1 AND memory_id = $2
    AND (memory_revision <> $3 OR NOT (topic_id = ANY($4::text[])))`, [owner, id, revision, topicIds]);
  const added = topicIds.filter((topicId) => !retained.includes(topicId));
  if (added.length) {
    await query(`
      INSERT INTO memory_topics (user_id, memory_id, topic_id, memory_revision, placed_at)
      SELECT $1, $2, topic_id, $3, $5 FROM unnest($4::text[]) AS topic_id`,
    [owner, id, revision, added, placementTime()]);
  }
}

/** @param {readonly TopicCardPlacementGuard[]} input @param {Iterable<string>} cardIds */
function snapshotCardGuards(input, cardIds) {
  const ids = new Set(cardIds);
  const guards = new Map(snapshotArray(input, ids.size).map(guard => {
    const { cardId, contentHash, offerState } = placementFields(guard, ["cardId", "contentHash", "offerState"]);
    if (!ids.delete(cardId)) throw new CoreError("invalid_input");
    return [cardId, { contentHash: nonempty(contentHash), offerState: placementOfferState(offerState) }];
  }));
  if (ids.size) throw new CoreError("invalid_input");
  return guards;
}

/** @param {Parameters<TopicStore["applyCardPlacement"]>[2]} basedOn @param {CardPlacementProposal} proposal */
function snapshotCardProposal(basedOn, proposal) {
  const indexRevision = basedOn?.indexRevision;
  if (!Number.isSafeInteger(indexRevision) || indexRevision < 0) throw new CoreError("invalid_input");
  const items = snapshotArray(placementFields(proposal, ["items"]).items, BATCH_LIMIT).map(item => {
    const { cardId, parentIds, newL1 } = placementFields(item, ["cardId", "parentIds", "newL1"]);
    const parents = snapshotArray(parentIds, 3).map(nonempty);
    if (new Set(parents).size !== parents.length) throw new CoreError("invalid_input");
    return { cardId: nonempty(cardId), parentIds: parents,
      ...(newL1 !== undefined && { newL1: placementTopic(snapshotNewTopic(newL1)) }) };
  });
  const ids = new Set(items.map(({ cardId }) => cardId));
  if (!items.length || ids.size !== items.length) throw new CoreError("invalid_input");
  return { indexRevision, items, guards: snapshotCardGuards(basedOn.cards, ids) };
}

// Document cards are a separate capability. Keep the memory port's own methods
// while satisfying the card hooks that core-next added to TopicStore.
class WithoutDocumentCards {
  /** @param {Tx} tx @param {Scope} scope */
  async pendingCards(tx, scope) {
    personalOwner(tx, scope);
    return [];
  }

  /** @param {Tx} tx @param {Scope} scope @returns {Promise<never>} */
  async applyCardPlacement(tx, scope) {
    personalOwner(tx, scope, true);
    throw new CoreError("capability_unavailable");
  }

  /** @param {Tx} tx @param {Scope} scope */
  async markCardsFailed(tx, scope) {
    personalOwner(tx, scope, true);
    throw new CoreError("capability_unavailable");
  }

  /** @param {Tx} tx @param {Scope} scope */
  async forCard(tx, scope) {
    personalOwner(tx, scope);
    return [];
  }

  /** @param {Tx} tx @param {Scope} scope */
  async dropCard(tx, scope) {
    personalOwner(tx, scope, true);
    return { dropped: 0 };
  }
}

/**
 * @param {import("./topics.d.mts").PostgresTopicOptions} [options]
 * @returns {Placement}
 */
export function createPostgresTopicStore({
  textMarks = false, now = Date.now, topicRetryAfterMs = 3_600_000, topicMaxAttempts = 3, hashSessionKey, documentCards, fingerprintKeys,
  keptFacts,
  wholeDocuments,
} = {}) {
  validateLimit(topicMaxAttempts, 3);
  if (!Number.isSafeInteger(topicRetryAfterMs) || topicRetryAfterMs < 0) throw new CoreError("invalid_input");
  const readFileableCards = documentCards?.readFileableCards;
  const regroupMasks = createRegroupMaskReads();
  /** @type {WeakMap<Run, Promise<{ sources: string[], cardTopics: string[] }>>} */
  const catalogProofs = new WeakMap();

  /** @param {Query} query @param {string} owner @param {Run} run */
  async function rowVisibility(query, owner, run) {
    const facts = keptFacts ? await confirmedFacts(keptFacts, query, owner) : run.visibilityFacts;
    return readVisibility(query, owner, hashSessionKey, facts, undefined, ROW_CHECKS);
  }

  /** @param {Query} query @param {string} owner @param {any[]} rows @param {string} [idField]
   * @param {Map<string, Links>} [sources]
   * @param {Parameters<NonNullable<typeof readFileableCards>>[4]} [transient] */
  async function visibleCardRows(query, owner, rows, idField = "id", sources, transient) {
    if (!readFileableCards || !rows.length) return [];
    const hashes = await readFileableCards(query, owner, rows.map(row => row[idField]), sources, transient);
    return rows.filter(row => hashes.get(row[idField]) === row.content_hash);
  }

  /** @param {Query} query @param {string} owner @param {Visibility} visibility @param {string[] | null} [topicIds] */
  async function deliveredTitleSources(query, owner, visibility, topicIds) {
    const ids = await visibleTitleSources(query, owner, visibility, textMarks, topicIds);
    return maskTitleSources(query, owner, visibility, ids);
  }

  /** @param {Query} query @param {string} owner @param {Visibility} visibility */
  function deliveredTitleTopics(query, owner, visibility) {
    return visibleTitleTopics(query, owner, visibility, ids => maskTitleSources(query, owner, visibility, ids), textMarks);
  }

  /** @param {Query} query @param {string} owner @param {Visibility} visibility @param {string[]} ids */
  async function maskTitleSources(query, owner, visibility, ids) {
    if (!ids.length) return ids;
    const hidden = await topicReceiptMask(query, owner, visibility)?.(ids);
    return hidden?.size ? ids.filter(id => !hidden.has(id)) : ids;
  }

  /** @param {Query} query @param {string} owner @param {Visibility} visibility */
  function topicReceiptMask(query, owner, visibility) {
    const scope = { owner, namespace: null };
    const check = createMaskedFactCheck(scope, visibility.selectedFacts([null]), () => fingerprintKeys?.(owner) ?? [], "raw");
    if (!check) return;
    return (/** @type {string[]} */ ids) => hiddenReceiptMemories(query, owner, ids, check);
  }

  /** @param {Query} query @param {string} owner @param {Visibility} visibility
   * @param {(row: any) => string} idOf */
  function topicMemberVisibility(query, owner, visibility, idOf) {
    const mask = topicReceiptMask(query, owner, visibility);
    /** @param {any[]} rows */
    return async rows => {
      const visible = await visibleRows(visibility, owner, rows);
      if (!mask || !visible.length) return visible;
      const hidden = await mask(visible.map(idOf));
      return hidden.size ? visible.filter(row => !hidden.has(idOf(row))) : visible;
    };
  }

  /** @param {Query} query @param {string} owner @param {string[]} ids
   * @param {(texts: readonly string[], evidence: unknown) => Promise<import("./masked-judgment.mjs").MaskedTextVerdict>} check
   * @param {boolean} [keyed] */
  async function hiddenReceiptMemories(query, owner, ids, check, keyed = false) {
    /** @type {Set<string>} */
    const hidden = new Set();
    for (let offset = 0; offset < ids.length; offset += TITLE_SOURCE_BATCH) {
      const batch = ids.slice(offset, offset + TITLE_SOURCE_BATCH);
      /** @type {Map<string, { texts: string[], evidence: unknown[], lastRawId?: string }>} */
      const byMemory = new Map();
      let after = null;
      while (true) {
        // Fetch each archived address once per batch. Receipt identity is its primary-key tuple.
        const { rows } = await query(`SELECT r.id, r.content,
            CASE WHEN $5::boolean THEN encode(sha256(convert_to(r.content, 'UTF8')), 'hex') END AS content_digest,
            jsonb_agg(DISTINCT jsonb_build_array(receipt.memory_id, receipt.client, receipt.session_id, receipt.message_id)
              ORDER BY jsonb_build_array(receipt.memory_id, receipt.client, receipt.session_id, receipt.message_id)) AS receipts
          FROM core_memory_receipts receipt JOIN raw_messages r ON r.user_id = receipt.user_id
            AND r.session_id = receipt.session_id AND r.message_id = receipt.message_id AND (${titleReceiptClients})
          WHERE receipt.user_id = $1 AND receipt.memory_id = ANY($2::text[])
            AND receipt.forgotten_at IS NULL AND r.content <> ''${wholeDocuments ? " AND NOT starts_with(receipt.session_id, 'mcp-save:')" : ""}
            AND ($3::text IS NULL OR r.id COLLATE "C" > $3)
          GROUP BY r.id ORDER BY r.id COLLATE "C" LIMIT $4`, [owner, batch, after, TITLE_RECEIPT_PAGE, keyed]);
        for (const { id: rawId, content, content_digest, receipts } of rows) {
          for (const receipt of receipts) {
            const [id] = receipt;
            let joined = byMemory.get(id);
            if (!joined) byMemory.set(id, joined = { texts: [], evidence: [] });
            if (joined.lastRawId !== rawId) {
              joined.texts.push(content);
              joined.lastRawId = rawId;
            }
            if (keyed) joined.evidence.push([rawId, content_digest, receipt]);
          }
        }
        if (rows.length < TITLE_RECEIPT_PAGE) break;
        after = rows.at(-1).id;
      }
      for (const [id, { texts, evidence }] of byMemory) {
        if (await check(texts, evidence) !== "clear") hidden.add(id);
      }
    }
    return hidden;
  }

  /** @param {Query} query @param {string} owner @param {string[] | null} [ids]
   * @param {Set<string>} [originalTopics]
   * @param {import("./regroup-mask-cache.mjs").RegroupMaskCache} [cache] */
  async function visibleCardProofs(query, owner, ids = null, originalTopics, cache) {
    /** @type {Map<string, TopicTitleCardSource[]>} */
    const proofs = new Map();
    if (ids?.length === 0) return proofs;
    const { rows } = await query(`SELECT topic_id, card_sources FROM topic_title_card_provenance
      WHERE user_id = $1 AND NOT retired AND ($2::text[] IS NULL OR topic_id = ANY($2))`, [owner, ids]);
    const cardIds = new Set();
    for (const { topic_id, card_sources } of rows) {
      const proof = parseTitleCardSources(card_sources);
      if (!proof) continue;
      proofs.set(topic_id, proof);
      for (const { cardId } of proof) cardIds.add(cardId);
    }
    /** @type {Map<string, string> | undefined} */
    const originalHashes = originalTopics && new Map();
    const hashes = cardIds.size && readFileableCards
      ? await readFileableCards(query, owner, [...cardIds], undefined, { originalHashes, regroupCache: cache }) : new Map();
    for (const [id, proof] of proofs) {
      if (originalTopics && proof.every(({ cardId, contentHash }) => originalHashes?.get(cardId) === contentHash)) {
        originalTopics.add(id);
      }
      if (!proof.every(({ cardId, contentHash }) => hashes.get(cardId) === contentHash)) proofs.delete(id);
    }
    return proofs;
  }

  /** @param {Query} query @param {string} owner @param {Run} run @param {number} indexRevision
   * @param {import("./regroup-mask-cache.mjs").RegroupMaskCache} cache */
  async function regroupSnapshot(query, owner, run, indexRevision, cache) {
    const visibility = await rowVisibility(query, owner, run);
    const facts = visibility.selectedFacts([null]);
    const keys = regroupMaskKeys(() => fingerprintKeys?.(owner) ?? []);
    // A match only rules out a context change. Receipt and card evidence still need their own verdicts.
    // Keys only matter once a fact masks text; without one, the writer does not load them, as before, so a
    // key outage cannot stop an owner who has nothing masked. A newly marked fact changes the facts digest.
    const masksText = facts.some(({ fact }) => fact.kind === "text" && fact.text.maskedSpans !== undefined);
    cache.context?.(facts, masksText ? await keys.digest() : null);
    const originalIds = await visibleTitleSources(query, owner, visibility, textMarks);
    const check = createRegroupReceiptCheck({ owner, namespace: null }, facts, keys, cache);
    const hiddenSources = check && await hiddenReceiptMemories(query, owner, originalIds, check, true);
    const sourceIds = hiddenSources?.size ? originalIds.filter(id => !hiddenSources.has(id)) : originalIds;
    /** @type {Set<string>} */
    const originalCardTopics = new Set();
    const cardProofs = await visibleCardProofs(query, owner, null, originalCardTopics, cache);
    // Card-proof titles hidden only by masking also need the original side.
    const compareOriginal = originalIds !== sourceIds || originalCardTopics.size !== cardProofs.size;
    const params = [owner, sourceIds, [...cardProofs.keys()]];
    const { rows: catalog } = await query(
      `SELECT ${topicColumns("$2", "$3")}${compareOriginal ? `, ${visibleTopicTitle("$4", "$5")} AS original_title` : ""}, t.title_key
      FROM topics t WHERE t.user_id = $1`, compareOriginal ? [...params, originalIds, [...originalCardTopics]] : params);
    const delivered = new Set(sourceIds);
    /** @type {Set<string>} */
    const frozen = new Set(catalog.filter(row => compareOriginal && row.level === 2 && row.title === null && row.original_title !== null)
      .map(row => row.id));
    /** @type {Set<string>} */
    const protectedTopics = new Set();
    if (!catalog.length) {
      return { snapshot: topicRegroupSnapshot(indexRevision, [], new Map(), new Map()), delivered, frozen, protectedTopics, storedKeys: new Map() };
    }

    const members = await visibleFiledMemories(query, owner, visibility, textMarks);
    const sourceSet = new Set(check ? originalIds : []);
    const extraHidden = check && await hiddenReceiptMemories(query, owner,
      members.flatMap(id => sourceSet.has(id) ? [] : [id]), check, true);
    const hiddenMembers = new Set(check ? members.flatMap(id =>
      hiddenSources?.has(id) || extraHidden?.has(id) ? [id] : []) : []);
    /** @type {Set<string>} */
    const skipped = new Set();
    /** @type {Set<string>} */
    const originalCards = new Set();
    const cards = readFileableCards ? await filteredPage((after, size) => query(`
      SELECT c.id, c.content_hash FROM document_cards c
      WHERE ${PERSONAL_CARD} AND ${LIVE_CARD} AND ($2::text IS NULL OR c.id COLLATE "C" > $2)
        AND EXISTS (SELECT 1 FROM card_topics ct JOIN card_placements p ON
          (p.user_id, p.card_id, p.content_hash) = (ct.user_id, ct.card_id, ct.content_hash) AND p.status = 'filed'
        WHERE (ct.user_id, ct.card_id, ct.content_hash) = (c.user_id, c.id, c.content_hash))
      ORDER BY c.id COLLATE "C" LIMIT $3`, [owner, after?.id ?? null, size]),
    rows => visibleCardRows(query, owner, rows, "id", undefined, { skipped, originalCards, regroupCache: cache })) : [];
    const { rows: memberCounts } = await query(`
      SELECT topic_id, sum(count)::text AS count FROM (
        SELECT mt.topic_id, count(*) FROM ${memberTopicsIn("$2")} ${currentMemberJoin}
        WHERE ${currentMemory("m")} GROUP BY mt.topic_id
        UNION ALL
        SELECT ct.topic_id, count(*) FROM card_topics ct ${currentCardMemberJoin}
        WHERE ct.user_id = $1 AND ct.card_id = ANY($3::text[]) GROUP BY ct.topic_id
      ) AS counts GROUP BY topic_id`, [owner, members.filter(id => !hiddenMembers.has(id)), cards.map(row => row.id)]);
    const counts = new Map(memberCounts.map(({ topic_id, count }) => [topic_id, Number(count)]));
    const originalCounts = skipped.size || hiddenMembers.size ? new Map(counts) : counts;
    if (hiddenMembers.size) {
      const { rows } = await query(`
        SELECT mt.topic_id, count(*)::text AS original_count FROM ${memberTopicsIn("$2")} ${currentMemberJoin}
        WHERE ${currentMemory("m")} GROUP BY mt.topic_id`, [owner, [...hiddenMembers]]);
      for (const { topic_id, original_count } of rows) {
        protectedTopics.add(topic_id);
        originalCounts.set(topic_id, (originalCounts.get(topic_id) ?? 0) + Number(original_count));
      }
    }
    if (skipped.size) {
      const { rows: protectedMembers } = await query(`
        SELECT ct.topic_id, count(*) FILTER (WHERE ct.card_id = ANY($3::text[]))::text AS original_count
        FROM card_topics ct ${currentCardMemberJoin}
        WHERE ct.user_id = $1 AND ct.card_id = ANY($2::text[]) GROUP BY ct.topic_id`, [owner, [...skipped], [...originalCards]]);
      for (const { topic_id, original_count } of protectedMembers) {
        protectedTopics.add(topic_id);
        originalCounts.set(topic_id, (originalCounts.get(topic_id) ?? 0) + Number(original_count));
      }
    }

    if (frozen.size || protectedTopics.size) {
      let frozenCount;
      // Follow stored edges in both directions until no new parent island is found.
      do {
        frozenCount = frozen.size;
        for (const { id, level, parent_ids } of catalog) {
          if (level !== 1 || (!protectedTopics.has(id) && !parent_ids.some(parent => frozen.has(parent)))) continue;
          protectedTopics.add(id);
          for (const parent of parent_ids) frozen.add(parent);
        }
      } while (frozen.size !== frozenCount);
    }
    const visible = catalog.filter(({ id }) => !frozen.has(id) && !protectedTopics.has(id));
    const { rows: bindings } = await query(`SELECT topic_id, memory_id, memory_revision FROM topic_title_sources
      WHERE user_id = $1 AND topic_id = ANY($2::text[])`, [owner, visible.filter(row => row.title !== null)
      .map(row => row.id)]);
    /** @type {Map<string, TopicTitleSource[]>} */
    const sources = new Map();
    for (const { topic_id, memory_id, memory_revision } of bindings) {
      const current = sources.get(topic_id) ?? [];
      current.push({ memoryId: memory_id, revision: memory_revision });
      sources.set(topic_id, current);
    }
    const shown = visible.map(toTopic);
    let modeBasis;
    if (compareOriginal || skipped.size || hiddenMembers.size) {
      const original = catalog.map(row => toTopic(compareOriginal ? { ...row, title: row.original_title } : row));
      const originalBasis = regroupModeBasis(topicRegroupSnapshot(indexRevision, original, originalCounts, new Map()));
      const shownBasis = regroupModeBasis(topicRegroupSnapshot(indexRevision, shown, counts, new Map()));
      if (JSON.stringify(originalBasis) !== JSON.stringify(shownBasis)) modeBasis = originalBasis;
    }
    const snapshot = topicRegroupSnapshot(indexRevision, shown, counts, sources, cardProofs, modeBasis);
    const storedKeys = new Map(frozen.size ? catalog.filter(row => row.level === 2).map(row => [row.id, row.title_key]) : []);
    return { snapshot, delivered, frozen, protectedTopics, storedKeys };
  }

  /**
   * @overload
   * @param {Tx} tx @param {Scope} scope @param {string} topicId @param {HostedTopicPage} options
   * @returns {Promise<HostedTopicMemberPage>}
   */
  /**
   * @overload
   * @param {Tx} tx @param {Scope} scope @param {string} topicId
   * @param {TopicPage & {projection?: "hosted"}} options @returns {Promise<TopicMemberPage>}
   */
  /** @param {Tx} tx @param {Scope} scope @param {string} topicId
   * @param {TopicPage & {projection?: "hosted"}} options */
  async function members(tx, scope, topicId, options) {
    const owner = personalOwner(tx, scope);
    const { cursor, limit, projection } = options;
    validateLimit(limit);
    return runOperation(tx, async (query, run) => {
      const hosted = projection === "hosted";
      if (hosted) {
        if (!validHostedTopicId(topicId)) throw new CoreError("not_found");
        const { rows: [found] } = await query("SELECT level FROM topics WHERE user_id = $1 AND id = $2", [owner, topicId]);
        if (!found) throw new CoreError("not_found");
      }
      const page = hosted
        ? hostedTopicMemberPage({ cursor, limit }, { owner, namespace: null }, topicId, await readIndexRevision(query, owner, run))
        : await readPage(query, owner, "members", topicId, limit, cursor, run);
      const after = "after" in page ? page.after : null;
      if (!sqlText(topicId)) return { items: [], nextCursor: null };
      const visibility = await rowVisibility(query, owner, run);
      const columns = visibility.candidateColumns([null], { textMarks });
      const visibleMembers = topicMemberVisibility(query, owner, visibility, row => row.memory_id ?? row.member_id);
      const childTopics = `child_topics AS (
            SELECT t.id FROM topics t WHERE t.user_id = $1 AND t.id = $2 AND t.level = 1
            UNION ALL
            SELECT e.child_id FROM topics t JOIN topic_edges e ON e.user_id = t.user_id AND e.parent_id = t.id
            WHERE t.user_id = $1 AND t.id = $2 AND t.level = 2
          )`;
      /** @param {boolean} hasMembers @returns {Promise<TopicMemberPage["topic"]>} */
      async function header(hasMembers) {
        const sources = hasMembers ? await deliveredTitleSources(query, owner, visibility, [topicId]) : [];
        const cardProofs = hasMembers ? await visibleCardProofs(query, owner, [topicId]) : new Map();
        const { rows: [row] } = await query(`
          SELECT t.id, t.level, ${hasMembers ? visibleTopicTitle("$3", "$4") : "NULL"} AS title FROM topics t
          WHERE t.user_id = $1 AND t.id = $2`, hasMembers ? [owner, topicId, sources, [...cardProofs.keys()]] : [owner, topicId]);
        return row && { id: row.id, level: row.level === 1 ? "L1" : "L2", title: row.title };
      }
      if ("finish" in page || !readFileableCards) {
        /** @type {Parameters<typeof filteredPage>[0]} */
        const loadMemories = (after, size) => query(`
          WITH ${childTopics}, current_members AS (
            SELECT mt.memory_id, max(mt.placed_at) AS placed_at
            FROM child_topics c JOIN memory_topics mt ON mt.topic_id = c.id ${currentMemberJoin}
            WHERE mt.user_id = $1 AND ${currentMemory("m")} GROUP BY mt.memory_id
          )
          SELECT ${columns}, memory_id, (extract(epoch FROM placed_at) * 1000000)::bigint::text AS placed_at_us
          FROM current_members c JOIN memories m ON m.user_id = $1 AND m.id = c.memory_id
          WHERE ($3::bigint IS NULL OR ${hosted
            ? "(extract(epoch FROM c.placed_at) * 1000000, c.memory_id) < ($3::bigint, $4::text)"
            : `(c.placed_at, c.memory_id COLLATE "C") < (${timestampUs("$3")}, $4::text)`})
          ORDER BY ${hosted ? hostedNewestFirst : newestFirst} LIMIT $5`,
        [owner, topicId, after?.placed_at_us ?? null, after?.memory_id ?? null, size]);
        const rows = await filteredPage(loadMemories, visibleMembers, limit + 1, "offset" in page ? page.offset : 0,
          after && { placed_at_us: after.placedAtUs.toString(), memory_id: after.id });
        let hasMembers = rows.length > 0 || (cursor !== null &&
          (await filteredPage(loadMemories, visibleMembers, 1)).length > 0);
        if ("finish" in page) {
          if (!hasMembers && readFileableCards) {
            const cards = await filteredPage((after, size) => query(`
              WITH ${childTopics}
              SELECT ct.card_id AS id, ct.content_hash
              FROM child_topics child JOIN card_topics ct ON ct.topic_id = child.id ${currentCardMemberJoin}
              WHERE ct.user_id = $1 AND ($3::text IS NULL OR ct.card_id COLLATE "C" > $3)
              GROUP BY ct.card_id, ct.content_hash ORDER BY ct.card_id COLLATE "C" LIMIT $4`,
            [owner, topicId, after?.id ?? null, size]), rows => visibleCardRows(query, owner, rows), 1);
            hasMembers = cards.length > 0;
          }
          const topic = await header(hasMembers);
          if (!topic) throw new CoreError("not_found");
          const { items, nextCursor } = page.finish(rows.map(row => ({
            id: row.memory_id, placedAtUs: BigInt(row.placed_at_us),
          })));
          return { topic, items: items.map(member => ({ kind: "memory", ...member })), nextCursor };
        }
        const { items, nextCursor } = page.slice(rows);
        const topic = await header(hasMembers);
        return { ...(topic && { topic }),
          items: items.map((row) => ({ kind: "memory", id: row.memory_id, placedAtUs: BigInt(row.placed_at_us) })), nextCursor };
      }
      /** @type {Parameters<typeof filteredPage>[0]} */
      const loadMembers = (after, size) => query(`
        WITH ${childTopics}, current_members AS (
          SELECT mt.memory_id AS member_id, max(mt.placed_at) AS placed_at, 'memory' AS member_kind, NULL::text AS content_hash
          FROM child_topics c JOIN memory_topics mt ON mt.topic_id = c.id ${currentMemberJoin}
          WHERE mt.user_id = $1 AND ${currentMemory("m")} GROUP BY mt.memory_id
          UNION ALL
          SELECT ct.card_id, max(ct.placed_at), 'card', ct.content_hash
          FROM child_topics child JOIN card_topics ct ON ct.topic_id = child.id ${currentCardMemberJoin}
          WHERE ct.user_id = $1 GROUP BY ct.card_id, ct.content_hash
        )
        SELECT ${columns}, c.member_id, c.member_kind, c.content_hash,
          (extract(epoch FROM placed_at) * 1000000)::bigint::text AS placed_at_us
        FROM current_members c LEFT JOIN memories m ON c.member_kind = 'memory' AND m.user_id = $1 AND m.id = c.member_id
        WHERE ($3::bigint IS NULL OR (c.placed_at, c.member_id COLLATE "C", c.member_kind COLLATE "C") <
          (${timestampUs("$3")}, $4::text, $5::text))
        ORDER BY ${mixedNewestFirst} LIMIT $6`,
      [owner, topicId, after?.placed_at_us ?? null, after?.member_id ?? null, after?.member_kind ?? null, size]);
      /** @type {Parameters<typeof filteredPage>[1]} */
      const filterMembers = async rows => {
        const memories = await visibleMembers(rows.filter(row => row.member_kind === "memory"));
        const cards = await visibleCardRows(query, owner, rows.filter(row => row.member_kind === "card"), "member_id");
        const visible = new Set([...memories, ...cards]);
        return rows.filter(row => visible.has(row));
      };
      const rows = await filteredPage(loadMembers, filterMembers, limit + 1, page.offset);
      const { items, nextCursor } = page.slice(rows);
      const topic = await header(rows.length > 0 ||
        (page.offset > 0 && (await filteredPage(loadMembers, filterMembers, 1)).length > 0));
      return { ...(topic && { topic }),
        items: items.map(row => ({ kind: row.member_kind, id: row.member_id, placedAtUs: BigInt(row.placed_at_us) })), nextCursor };
    });
  }

  /** @type {MemoryPlacement} */
  const placement = {
    async memoryCounts(tx, scope) {
      const owner = personalOwner(tx, scope);
      return runOperation(tx, async (query, run) => {
        const visibility = await rowVisibility(query, owner, run);
        const facts = await hostedTopicFactParams(query, owner, visibility, false, textMarks);
        const { rows: [row] } = await query(`WITH ${hostedTopicFactCtes}
          SELECT count(*) AS memory_count,
            count(*) FILTER (WHERE p.memory_id IS NULL OR (p.status = 'failed' AND p.attempts < $5)
              OR (${hasMemoryReoffer("p")} AND (${unfiledFailureAttempts("p", 2)}) < $5)) AS pending
            FROM memories m ${hostedTopicReceiptJoin} ${currentPlacementJoin}
            WHERE m.user_id = $1 AND ${currentMemory("m")} AND ${passesHostedTopicFacts}`, [...facts, topicMaxAttempts]);
        return { memoryCount: Number(row.memory_count), pending: Number(row.pending) };
      });
    },

    async unfiled(tx, scope, { cursor, limit }) {
      const owner = personalOwner(tx, scope);
      const position = readUnfiledCursor(owner, cursor, limit);
      return runOperation(tx, async (query, run) => {
        const revision = await readIndexRevision(query, owner, run);
        if (position && position.revision !== revision) throw new CoreError("cursor_stale");
        const visibility = await rowVisibility(query, owner, run);
        const facts = await hostedTopicFactParams(query, owner, visibility, true, textMarks);
        // Compact JSON has the same bytes as JSON.stringify on UTF-8 [id, revision] pairs.
        const { rows } = await query(`WITH ${hostedTopicFactCtes}, visible AS MATERIALIZED (
            SELECT m.id, m.revision, ${unfiledCreatedAtUs} AS created_at_us FROM memories m ${hostedTopicReceiptJoin}
            WHERE m.user_id = $1 AND ${currentMemory("m")} AND ${unfiledMemory} AND ${passesHostedTopicFacts}
          ), totals AS (
            SELECT count(*) AS count, encode(sha256(convert_to(COALESCE('[' ||
              string_agg('[' || to_json(id)::text || ',' || revision::text || ']', ',' ORDER BY id COLLATE "C")
              || ']', '[]'), 'UTF8')), 'hex') AS digest FROM visible
          )
          SELECT totals.*, page.id, page.revision, page.created_at_us::text AS created_at_us
          FROM totals LEFT JOIN LATERAL (
            SELECT id, revision, created_at_us FROM visible
            WHERE $5::numeric IS NULL OR (created_at_us, id COLLATE "C") < ($5, $6::text)
            ORDER BY created_at_us DESC, id COLLATE "C" DESC LIMIT $7
          ) page ON true ORDER BY page.created_at_us DESC, page.id COLLATE "C" DESC`,
        [...facts, position?.createdAtUs.toString() ?? null, position?.id ?? null, limit + 1]);
        const [{ count, digest }] = rows;
        const page = rows.flatMap(row => row.id === null ? [] : [
          { id: row.id, revision: Number(row.revision), createdAtUs: BigInt(row.created_at_us) },
        ]);
        return unfiledPage(owner, revision, digest, Number(count), page, limit, position);
      });
    },

    async pending(tx, scope, options) {
      const owner = personalOwner(tx, scope);
      const { limit, includeOfferState } = options;
      validateLimit(limit, BATCH_LIMIT);
      return runOperation(tx, async (query, run) => {
        const visibility = await rowVisibility(query, owner, run);
        const columns = visibility.candidateColumns([null], { textMarks });
        const cutoff = new Date(now() - topicRetryAfterMs);
        const rows = await visiblePage(visibility, owner, (after, size) => query(`
          SELECT ${columns}, m.created_at::text AS created_at_key, p.status, ${memoryReoffers}
          FROM memories m ${currentPlacementJoin}
          WHERE m.user_id = $1 AND ${currentMemory("m")}
            AND (p.memory_id IS NULL OR (p.status = 'failed' AND p.code = ANY($2::text[])
              AND p.attempts < $3 AND p.placed_at <= $4)
              OR (${hasMemoryReoffer("p")} AND (p.code = '${memoryReofferCode}' OR
                (split_part(p.code, ':', 3) = ANY($2::text[]) AND (${unfiledFailureAttempts("p", 2)}) < $3 AND p.placed_at <= $4))))
            AND ($5::timestamptz IS NULL OR (m.created_at, m.id COLLATE "C") > ($5, $6::text))
          ORDER BY m.created_at, m.id COLLATE "C" LIMIT $7`,
        [owner, TOPIC_RETRYABLE_CODES, topicMaxAttempts, cutoff, after?.created_at_key ?? null, after?.id ?? null, size]), limit);
        return rows.map(row => ({ memoryId: row.id, revision: row.revision,
          ...(includeOfferState && { offerState: memoryOfferState(row) }),
        }));
      });
    },

    async catalog(tx, scope, options) {
      const owner = personalOwner(tx, scope);
      const { cursor, limit } = options;
      validateLimit(limit);
      return runOperation(tx, async (query, run) => {
        const page = await readPage(query, owner, "catalog", null, limit, cursor, run);
        let proof = catalogProofs.get(run);
        if (!proof) {
          proof = (async () => {
            const visibility = await rowVisibility(query, owner, run);
            const sources = tx.readOnly ? await deliveredTitleTopics(query, owner, visibility) :
              await deliveredTitleSources(query, owner, visibility);
            const cards = await visibleCardProofs(query, owner);
            return { sources, cardTopics: [...cards.keys()] };
          })();
          if (tx.readOnly) catalogProofs.set(run, proof);
        }
        const { sources, cardTopics } = await proof;
        const { rows } = await query(`
          WITH denied_topics AS (
            SELECT DISTINCT s.topic_id FROM topic_title_sources s
            JOIN memories m ON m.user_id = s.user_id AND m.id = s.memory_id
            WHERE s.user_id = $1 AND EXISTS (SELECT 1 FROM core_forgotten_sources WHERE user_id = $1)
              AND ${memorySourceDenied("m")}
          ), catalog AS (
            SELECT ${topicColumns("$2", "$5", false, tx.readOnly)} FROM topics t
            WHERE t.user_id = $1 AND NOT EXISTS (SELECT 1 FROM denied_topics WHERE topic_id = t.id)
          )
          SELECT id, level, title, ARRAY(SELECT parent FROM unnest(parent_ids) parent
            WHERE NOT EXISTS (SELECT 1 FROM denied_topics WHERE topic_id = parent)) AS parent_ids FROM catalog
          ORDER BY ${topicOrder} LIMIT $3 OFFSET $4`, [owner, sources, limit + 1, page.offset, cardTopics]);
        const { items, nextCursor } = page.slice(rows);
        return { items: items.map(toTopic), nextCursor, exhausted: nextCursor === null, indexRevision: page.indexRevision };
      });
    },

    async indexRevision(tx, scope) {
      const owner = personalOwner(tx, scope);
      return runOperation(tx, (query, run) => readIndexRevision(query, owner, run));
    },

    async regroupSnapshot(tx, scope) {
      const owner = personalOwner(tx, scope);
      const cache = regroupMasks.forTransaction(tx);
      return runOperation(tx, async (query, run) =>
        (await regroupSnapshot(query, owner, run, await readIndexRevision(query, owner, run), cache)).snapshot);
    },

    async prepareRegroupMasks(tx, scope, _snapshot) {
      const owner = personalOwner(tx, scope);
      return regroupMasks.prepare(owner);
    },

    async applyRegroup(tx, scope, indexRevision, callerProposal) {
      const owner = personalOwner(tx, scope, true);
      const proposal = structuredClone(callerProposal);
      if (!Number.isSafeInteger(indexRevision) || indexRevision < 0) throw new CoreError("invalid_input");
      return runOperation(tx, async (query, run) => {
        if (await readIndexRevision(query, owner, run) !== indexRevision) throw new CoreError("topic_index_moved");
        const { snapshot, delivered, frozen, protectedTopics, storedKeys } = await regroupSnapshot(
          query, owner, run, indexRevision, regroupMasks.forTransaction(tx));
        const plan = planTopicRegroup(snapshot, proposal, () => crypto.randomUUID());
        const { titles, assignments, deleted, counts } = regroupWrites(snapshot, plan, frozen, protectedTopics, storedKeys, delivered);
        if (!titles.length && !assignments.length && !deleted.length) return counts;

        if (titles.length) {
          const { rows: conflicts } = await query(`SELECT 1 FROM topics WHERE user_id = $1 AND level = 2
            AND title_key = ANY($2::text[]) AND NOT (id = ANY($3::text[])) LIMIT 1`, [
            owner, titles.map(({ title }) => titleKey(title)), [...deleted, ...titles.map(({ id }) => id)],
          ]);
          if (conflicts.length) throw new CoreError("moc_title_conflict");
          await query(certifyTitleWrites);
        }
        if (deleted.length) await query("DELETE FROM topics WHERE user_id = $1 AND id = ANY($2::text[])", [owner, deleted]);

        const renamed = titles.filter(({ create }) => !create).map(({ id }) => id);
        if (renamed.length) {
          // Release the renames' old unique keys together, including title swaps.
          await query("UPDATE topics SET title_key = chr(1) || id WHERE user_id = $1 AND id = ANY($2::text[])",
            [owner, renamed]);
          await query("DELETE FROM topic_title_sources WHERE user_id = $1 AND topic_id = ANY($2::text[])",
            [owner, renamed]);
        }
        for (const { id, title, sources, cardSources, create } of titles) {
          if (create) {
            await insertTopic(query, owner, { id, level: "L2", title, parentIds: [] },
              sources.map(({ memoryId }) => memoryId), sources.map(({ revision }) => revision), cardSources);
          } else {
            await query("UPDATE topics SET title = $3, title_key = $4 WHERE user_id = $1 AND id = $2",
              [owner, id, title, titleKey(title)]);
            await writeCardProvenance(query, owner, id, cardSources);
            await query(`INSERT INTO topic_title_sources (user_id, topic_id, memory_id, memory_revision)
              SELECT $1, $2, memory_id, revision FROM unnest($3::text[], $4::integer[]) AS batch(memory_id, revision)`,
            [owner, id, sources.map(({ memoryId }) => memoryId), sources.map(({ revision }) => revision)]);
          }
        }

        if (assignments.length) {
          const children = assignments.map(({ id }) => id);
          await query(`DELETE FROM topic_edges WHERE user_id = $1 AND child_id = ANY($2::text[])
            ${frozen.size ? "AND NOT (parent_id = ANY($3::text[]))" : ""}`, frozen.size ? [owner, children, [...frozen]] : [owner, children]);
          const edges = assignments.flatMap(({ id, parentIds }) =>
            parentIds.filter(parent => !frozen.has(parent)).map(parent => ({ parent, child: id })));
          await query(`INSERT INTO topic_edges (user_id, parent_id, child_id)
            SELECT $1, parent, child FROM unnest($2::text[], $3::text[]) AS batch(parent, child)`,
          [owner, edges.map(({ parent }) => parent), edges.map(({ child }) => child)]);
        }
        await advanceIndex(query, owner, run);
        return counts;
      });
    },

    async applyPlacement(tx, scope, basedOn, proposal) {
      const owner = personalOwner(tx, scope, true);
      const { items } = snapshotProposal(proposal);
      const indexRevision = basedOn?.indexRevision;
      if (!Number.isSafeInteger(indexRevision) || indexRevision < 0) throw new CoreError("invalid_input");
      const ids = items.map(({ memoryId }) => memoryId);
      const guards = memoryGuards(snapshotArray(basedOn.memoryRevisions, ids.length), ids);
      const revisions = new Map(guards.map(({ memoryId, revision }) => [memoryId, revision]));

      return runOperation(tx, async (query, run) => {
        if (await readIndexRevision(query, owner, run) !== indexRevision) throw new CoreError("topic_index_moved");
        const visibility = await rowVisibility(query, owner, run);
        const columns = visibility.candidateColumns([null], { textMarks });
        const { rows: candidates } = await query(`
          SELECT ${columns}, p.status, ${memoryReoffers}, ARRAY(
            SELECT mt.topic_id FROM memory_topics mt
            WHERE mt.user_id = m.user_id AND mt.memory_id = m.id AND mt.memory_revision = m.revision
          ) AS topic_ids
          FROM memories m ${currentPlacementJoin}
          WHERE m.user_id = $1 AND m.id = ANY($2::text[]) AND ${currentMemory("m")}
          ORDER BY m.id COLLATE "C" FOR UPDATE OF m`, [owner, ids]);
        const rows = await visibleRows(visibility, owner, candidates);
        if (rows.length !== ids.length || rows.some(({ id, revision }) => revisions.get(id) !== revision)) {
          throw new CoreError("revision_conflict");
        }

        const existing = new Map(rows.map((row) => [row.id, row]));
        const stale = new Set(guards.filter(({ memoryId, offerState }) =>
          offerState !== undefined && memoryOfferState(existing.get(memoryId)) !== offerState).map(({ memoryId }) => memoryId));
        if (stale.size === items.length) throw new CoreError("revision_conflict");
        for (const id of stale) revisions.delete(id);
        const fresh = items.filter(({ memoryId }) => !stale.has(memoryId));
        const { createdTopics, topicIds } = await createTopics(query, owner, fresh, revisions);
        const placed = fresh.map(item => ({ memoryId: item.memoryId, topicIds: topicIds(item) }));
        let changed = createdTopics.length > 0;
        /** @type {Date | undefined} */
        let placedAt;
        for (const { memoryId, topicIds } of placed) {
          const before = existing.get(memoryId);
          const hasOutcome = before.status === "filed" || before.status === "unfiled";
          const remaining = before.reoffers;
          const retained = before.status === "filed" ? before.topic_ids : [];
          if (hasOutcome && !remaining && retained.length === topicIds.length && topicIds.every((id) => retained.includes(id))) continue;
          const reoffers = topicIds.length ? 0 : hasOutcome ? Math.max(0, remaining - 1) : REOFFERS;
          if (retained.length || topicIds.length) changed = true;
          await replaceMemberships(query, owner, memoryId, before.revision, topicIds, retained, reoffers, () => placedAt ??= new Date(now()));
        }
        if (changed) await advanceIndex(query, owner, run);
        return { placed, createdTopics,
          ...(stale.size && { stale: [...stale].map(memoryId => ({ memoryId, code: /** @type {const} */ ("revision_conflict") })) }) };
      });
    },

    async markFailed(tx, scope, memoryIds, code, observed) {
      const owner = personalOwner(tx, scope, true);
      if (!isErrorCode(code)) throw new CoreError("invalid_input");
      const ids = snapshotArray(memoryIds, undefined, false);
      if (ids.some((id) => typeof id !== "string" || !id)) throw new CoreError("invalid_input");
      const unique = [...new Set(ids)];
      const guards = observed && new Map(memoryGuards(snapshotArray(observed, unique.length), unique)
        .map(guard => [guard.memoryId, guard]));
      return runOperation(tx, async (query, run) => {
        const visibility = await rowVisibility(query, owner, run);
        const columns = visibility.candidateColumns([null], { textMarks });
        const { rows } = await query(`SELECT ${columns}, p.status, ${memoryReoffers}
          FROM memories m ${currentPlacementJoin}
          WHERE m.user_id = $1 AND m.id = ANY($2::text[]) AND ${currentMemory("m")}`, [owner, unique.filter(sqlText)]);
        const visibleIds = (await visibleRows(visibility, owner, rows)).filter(row => {
          const guard = guards?.get(row.id);
          return !guard || (guard.revision === row.revision &&
            (guard.offerState === undefined || memoryOfferState(row) === guard.offerState));
        }).map(({ id }) => id);
        if (guards && !visibleIds.length) return;
        await query(`
          INSERT INTO memory_placements (user_id, memory_id, memory_revision, status, code, attempts, placed_at)
          SELECT m.user_id, m.id, m.revision, 'failed', $3, 1, $4
          FROM memories m WHERE m.user_id = $1 AND m.id = ANY($2::text[])
          ON CONFLICT (user_id, memory_id) DO UPDATE SET
            memory_revision = EXCLUDED.memory_revision, placed_at = EXCLUDED.placed_at,
            status = CASE WHEN memory_placements.memory_revision = EXCLUDED.memory_revision AND ${hasMemoryReoffer("memory_placements")}
              THEN 'unfiled' ELSE EXCLUDED.status END,
            code = CASE WHEN memory_placements.memory_revision = EXCLUDED.memory_revision AND ${hasMemoryReoffer("memory_placements")}
              THEN '${memoryReofferCode}:' || least((${unfiledFailureAttempts("memory_placements", 2)}) + 1, 3)::text || ':' || EXCLUDED.code
              ELSE EXCLUDED.code END,
            attempts = CASE WHEN memory_placements.memory_revision <> EXCLUDED.memory_revision THEN 1
              WHEN ${hasMemoryReoffer("memory_placements")} THEN memory_placements.attempts
              ELSE least(memory_placements.attempts + 1, 3) END
          WHERE memory_placements.memory_revision <> EXCLUDED.memory_revision OR memory_placements.status = 'failed'
            OR ${hasMemoryReoffer("memory_placements")}`,
        [owner, visibleIds, code, new Date(now())]);
      });
    },

    async list(tx, scope, options) {
      const owner = personalOwner(tx, scope);
      const { level, cursor, limit, projection } = options;
      validateLimit(limit);
      if (level !== undefined && level !== "L1" && level !== "L2") throw new CoreError("invalid_input");
      return runOperation(tx, async (query, run) => {
        const hosted = projection === "hosted";
        const page = hosted
          ? hostedTopicListPage({ cursor, limit }, { owner, namespace: null }, level ?? null, await readIndexRevision(query, owner, run))
          : await readPage(query, owner, "list", level ?? null, limit, cursor, run);
        const after = "after" in page ? page.after : null;
        const visibility = await rowVisibility(query, owner, run);
        const memberIds = await visibleFiledMemories(query, owner, visibility, textMarks);
        const hidden = await topicReceiptMask(query, owner, visibility)?.(memberIds);
        const hiddenIds = hidden ? [...hidden] : [];
        // Regular lists retain the topic shell. Hosted lists require a positive visible member count.
        if ("finish" in page || !readFileableCards) {
          if (!memberIds.length) return { items: [], nextCursor: null };
          const byTopic = hosted && tx.readOnly;
          const sources = byTopic ? await deliveredTitleTopics(query, owner, visibility) :
            await deliveredTitleSources(query, owner, visibility);
          const cardProofs = hosted ? undefined : await visibleCardProofs(query, owner);
          const { rows } = await query(`
            WITH direct AS (
              SELECT mt.topic_id, mt.memory_id, mt.placed_at FROM ${memberTopicsIn("$5")}
              ${currentMemberJoin}
              WHERE ${currentMemory("m")}
            ), effective AS (
              SELECT topic_id, memory_id, placed_at FROM direct WHERE $2::smallint IS DISTINCT FROM 2
              UNION ALL
              SELECT e.parent_id, d.memory_id, max(d.placed_at) FROM direct d
              JOIN topic_edges e ON e.user_id = $1 AND e.child_id = d.topic_id
              WHERE $2::smallint IS DISTINCT FROM 1 GROUP BY e.parent_id, d.memory_id
            ), ranked AS (
              SELECT topic_id, memory_id, NOT (memory_id = ANY($8::text[])) AS delivered, row_number() OVER (
                PARTITION BY topic_id, memory_id = ANY($8::text[])
                ORDER BY ${hosted ? hostedNewestFirst : newestFirst}
              ) AS member_rank FROM effective
            ), summary AS (
              SELECT topic_id, count(*) FILTER (WHERE delivered) AS member_count,
                COALESCE(array_agg(memory_id ORDER BY member_rank) FILTER (WHERE delivered AND member_rank <= 3),
                  ARRAY[]::text[]) AS newest_member_ids
              FROM ranked GROUP BY topic_id ${hosted ? "HAVING bool_or(delivered)" : ""}
            )
            SELECT * FROM (
              SELECT ${topicColumns("$6", hosted ? undefined : "$7", hosted, byTopic)}, s.member_count, s.newest_member_ids
              FROM summary s JOIN topics t ON t.user_id = $1 AND t.id = s.topic_id
              WHERE ($2::smallint IS NULL OR t.level = $2) ${hosted ? `AND
                ($4::bigint IS NULL OR s.member_count < $4 OR (s.member_count = $4 AND t.id > $7::text))` : ""}
            ) listed ORDER BY ${hosted ? "member_count DESC, id LIMIT $3" : `${topicOrder} LIMIT $3 OFFSET $4`}`,
          [owner, level === undefined ? null : level === "L1" ? 1 : 2, limit + 1,
            "offset" in page ? page.offset : after?.memberCount ?? null, memberIds, sources,
            hosted ? after?.id ?? null : [...(cardProofs?.keys() ?? [])], hiddenIds]);
          if ("finish" in page) {
            const proofs = await visibleCardProofs(query, owner, rows.filter(row => row.title !== null).map(row => row.id));
            return page.finish(rows.map(row => ({
              ...toTopic(row), title: proofs.has(row.id) ? row.title : null,
              memberCount: Number(row.member_count), newestMemberIds: row.newest_member_ids,
            })));
          }
          const { items, nextCursor } = page.slice(rows);
          return { items: items.map(row => ({
            ...toTopic(row), memberCount: Number(row.member_count), newestMemberIds: row.newest_member_ids,
          })), nextCursor };
        }
        const cards = await filteredPage((after, size) => query(`
          SELECT c.id, c.content_hash FROM document_cards c
          WHERE ${PERSONAL_CARD} AND ${LIVE_CARD} AND ($2::text IS NULL OR c.id COLLATE "C" > $2)
            AND EXISTS (SELECT 1 FROM card_topics ct JOIN card_placements p ON
              (p.user_id, p.card_id, p.content_hash) = (ct.user_id, ct.card_id, ct.content_hash)
              WHERE (ct.user_id, ct.card_id, ct.content_hash) = (c.user_id, c.id, c.content_hash) AND p.status = 'filed')
          ORDER BY c.id COLLATE "C" LIMIT $3`, [owner, after?.id ?? null, size]),
        rows => visibleCardRows(query, owner, rows));
        if (!memberIds.length && !cards.length) return { items: [], nextCursor: null };
        const sources = await deliveredTitleSources(query, owner, visibility);
        const cardProofs = await visibleCardProofs(query, owner);
        const { rows } = await query(`
          WITH direct AS (
            SELECT mt.topic_id, mt.memory_id AS member_id, mt.placed_at, 'memory' AS member_kind FROM ${memberTopicsIn("$5")}
            ${currentMemberJoin}
            WHERE ${currentMemory("m")}
            UNION ALL
            SELECT ct.topic_id, ct.card_id, ct.placed_at, 'card' FROM card_topics ct ${currentCardMemberJoin}
            WHERE ct.user_id = $1 AND ct.card_id = ANY($7::text[])
          ), effective AS (
            SELECT topic_id, member_id, placed_at, member_kind FROM direct WHERE $2::smallint IS DISTINCT FROM 2
            UNION ALL
            SELECT e.parent_id, d.member_id, max(d.placed_at), d.member_kind FROM direct d
            JOIN topic_edges e ON e.user_id = $1 AND e.child_id = d.topic_id
            WHERE $2::smallint IS DISTINCT FROM 1 GROUP BY e.parent_id, d.member_id, d.member_kind
          ), ranked AS (
            SELECT topic_id, member_id, member_kind, NOT (member_id = ANY($9::text[])) AS delivered, row_number() OVER (
              PARTITION BY topic_id, member_kind, member_id = ANY($9::text[]) ORDER BY ${mixedNewestFirst}
            ) AS member_rank FROM effective
          ), summary AS (
            SELECT topic_id, count(*) FILTER (WHERE member_kind = 'memory' AND delivered) AS member_count,
              count(*) FILTER (WHERE member_kind = 'card') AS card_count,
              COALESCE(array_agg(member_id ORDER BY member_rank)
                FILTER (WHERE member_kind = 'memory' AND delivered AND member_rank <= 3),
                ARRAY[]::text[]) AS newest_member_ids
            FROM ranked GROUP BY topic_id
          )
          SELECT * FROM (
            SELECT ${topicColumns("$6", "$8")}, s.member_count, s.newest_member_ids, s.card_count
            FROM summary s JOIN topics t ON t.user_id = $1 AND t.id = s.topic_id
            WHERE $2::smallint IS NULL OR t.level = $2
          ) listed ORDER BY ${topicOrder} LIMIT $3 OFFSET $4`,
        [owner, level === undefined ? null : level === "L1" ? 1 : 2, limit + 1, page.offset,
          memberIds, sources, cards.map(({ id }) => id), [...cardProofs.keys()], hiddenIds]);
        const { items, nextCursor } = page.slice(rows);
        return { items: items.map((row) => ({
          ...toTopic(row), memberCount: Number(row.member_count), newestMemberIds: row.newest_member_ids,
          cardCount: Number(row.card_count),
        })), nextCursor };
      });
    },

    members,

    async forMemory(tx, scope, memoryId) {
      const owner = personalOwner(tx, scope);
      if (!sqlText(memoryId)) return [];
      return runOperation(tx, async (query, run) => {
        const visibility = await rowVisibility(query, owner, run);
        const columns = visibility.candidateColumns([null], { textMarks });
        const { rows } = await query(`
          SELECT ${columns}, ARRAY(
            SELECT mt.topic_id FROM memory_topics mt JOIN topics t ON t.user_id = mt.user_id AND t.id = mt.topic_id
            WHERE mt.user_id = m.user_id AND mt.memory_id = m.id AND mt.memory_revision = m.revision
            ORDER BY mt.topic_id COLLATE "C"
          ) AS topic_ids FROM memories m ${currentPlacementJoin}
          WHERE m.user_id = $1 AND m.id = $2 AND p.status = 'filed' AND ${currentMemory("m")}`, [owner, memoryId]);
        const [row] = await visibleRows(visibility, owner, rows);
        return row?.topic_ids ?? [];
      });
    },

    async forMemories(tx, scope, memoryIds) {
      const owner = personalOwner(tx, scope);
      const ids = snapshotArray(memoryIds, 100);
      validateLimit(ids.length);
      if (ids.some((id) => typeof id !== "string")) throw new CoreError("invalid_input");
      return runOperation(tx, async (query, run) => {
        const visibility = await rowVisibility(query, owner, run);
        const columns = visibility.candidateColumns([null], { textMarks });
        const { rows } = await query(`
          WITH requested AS (
            SELECT memory_id, min(position) AS position
            FROM unnest($2::text[]) WITH ORDINALITY AS input(memory_id, position) GROUP BY memory_id
          )
          SELECT ${columns}, ARRAY(
            SELECT t.id FROM memory_topics mt JOIN topics t ON t.user_id = mt.user_id AND t.id = mt.topic_id
            WHERE mt.user_id = m.user_id AND t.level = 1 AND mt.memory_id = m.id AND mt.memory_revision = p.memory_revision
              AND p.status = 'filed'
            ORDER BY t.id COLLATE "C"
          ) AS topic_ids
          FROM requested r JOIN memories m ON m.id = r.memory_id ${currentPlacementJoin}
          WHERE m.user_id = $1 AND ${currentMemory("m")} AND p.status IN ('filed', 'unfiled')
          ORDER BY r.position`, [owner, ids.filter(sqlText)]);
        const visible = await visibleRows(visibility, owner, rows);
        const topicIds = [...new Set(visible.flatMap(({ topic_ids }) => topic_ids))];
        const titles = new Map();
        if (topicIds.length) {
          const sources = await deliveredTitleSources(query, owner, visibility, topicIds);
          const proofs = await visibleCardProofs(query, owner, topicIds);
          const { rows: topics } = await query(`
            SELECT t.id, ${visibleTopicTitle("$3", "$4")} AS title FROM topics t
            WHERE t.user_id = $1 AND t.id = ANY($2::text[])`, [owner, topicIds, sources, [...proofs.keys()]]);
          for (const { id, title } of topics) titles.set(id, title);
        }
        return visible.map(({ id, topic_ids }) => ({
          memoryId: id,
          topics: topic_ids.map((/** @type {string} */ id) => ({ id, title: titles.get(id) ?? null })),
        }));
      });
    },

    async dropMemory(tx, scope, memoryId) {
      const owner = personalOwner(tx, scope, true);
      if (!sqlText(memoryId)) return { dropped: 0 };
      return runOperation(tx, async (query, run) => {
        // A drop keeps the outcome. Memory erase owns removal of outcomes and
        // retires the same sources as part of its owner index advance.
        const { rows: [result] } = await query(`
          WITH refs AS (
            DELETE FROM memory_topics
            WHERE user_id = $1 AND memory_id = $2 RETURNING 1
          ), sources AS (
            UPDATE topic_title_sources SET memory_revision = 0
            WHERE user_id = $1 AND memory_id = $2 AND memory_revision <> 0 RETURNING 1
          )
          SELECT (SELECT count(*) FROM refs) AS dropped, EXISTS (SELECT 1 FROM sources) AS retired`,
        [owner, memoryId]);
        const dropped = Number(result.dropped);
        if (dropped || result.retired) await advanceIndex(query, owner, run);
        return { dropped };
      });
    },
  };
  if (!readFileableCards) return Object.assign(new WithoutDocumentCards(), placement);
  /** @type {Pick<TopicStore, "pendingCards" | "applyCardPlacement" | "markCardsFailed" | "forCard" | "dropCard">} */
  const cardPlacement = {
    async pendingCards(tx, scope, { limit, cardIds, includeTitleSources, includeOfferState }) {
      const owner = personalOwner(tx, scope);
      validateLimit(limit, BATCH_LIMIT);
      const ids = cardIds === undefined ? null : snapshotArray(cardIds, BATCH_LIMIT).map(nonempty);
      return runOperation(tx, async query => {
        const cutoff = new Date(now() - topicRetryAfterMs);
        /** @type {Map<string, Links> | undefined} */
        const sources = includeTitleSources ? new Map() : undefined;
        const rows = await filteredPage((after, size) => query(`
          SELECT c.id, c.content_hash, c.created_at::text AS created_at_key, p.status, p.attempts,
            COALESCE(p.status = 'unfiled', false) AS unfiled
          FROM document_cards c ${currentCardPlacementJoin}
          WHERE ${PERSONAL_CARD} AND ${LIVE_CARD}
            AND ($9::text[] IS NULL OR c.id = ANY($9::text[]))
            AND (p.card_id IS NULL OR (p.attempts < $3 AND
              (p.placed_at <= $4 OR (p.status = 'unfiled' AND p.code IS NULL AND p.attempts <= $10)) AND (
              (p.status = 'failed' AND p.code = ANY($2::text[])) OR
              (p.status = 'unfiled' AND (p.code IS NULL OR
                (split_part(p.code, ':', 2) = ANY($2::text[]) AND (${unfiledFailureAttempts("p")}) < $3)))
            )))
            AND ($5::timestamptz IS NULL OR (COALESCE(p.status = 'unfiled', false), c.created_at, c.id COLLATE "C") > ($6::boolean, $5, $7::text))
          ORDER BY unfiled, c.created_at, c.id COLLATE "C" LIMIT $8`,
        [owner, TOPIC_RETRYABLE_CODES, topicMaxAttempts, cutoff, after?.created_at_key ?? null, after?.unfiled ?? null, after?.id ?? null, size, ids, REOFFERS]),
        rows => visibleCardRows(query, owner, rows, "id", sources), limit);
        return rows.map(row => ({ cardId: row.id, contentHash: row.content_hash,
          ...(includeOfferState && { offerState: cardOfferState(row) }),
          ...(sources && { titleSources: sources.get(row.id) ?? [] }) }));
      });
    },

    async applyCardPlacement(tx, scope, basedOn, proposal) {
      const owner = personalOwner(tx, scope, true);
      const { indexRevision, items, guards } = snapshotCardProposal(basedOn, proposal);
      const ids = [...guards.keys()];
      return runOperation(tx, async (query, run) => {
        if (await readIndexRevision(query, owner, run) !== indexRevision) throw new CoreError("topic_index_moved");
        await query(`SELECT c.id FROM document_cards c WHERE ${PERSONAL_CARD} AND c.id = ANY($2::text[])
          ORDER BY c.id COLLATE "C" FOR UPDATE OF c`, [owner, ids]);
        const opensTopics = items.some(({ newL1 }) => newL1);
        /** @type {Map<string, Links>} */
        const sourcesByCard = new Map();
        /** @type {Set<string>} */
        const skipped = new Set();
        const visible = await readFileableCards(query, owner, ids, opensTopics ? sourcesByCard : undefined, { skipped });
        const eligible = ids.filter(id => !skipped.has(id));
        if (eligible.some(id => visible.get(id) !== guards.get(id)?.contentHash)) throw new CoreError("revision_conflict");
        if (!eligible.length) return { placed: [], createdTopics: [], skipped: [...skipped] };
        const { rows } = await query(`
          SELECT p.card_id, p.content_hash, p.status, p.code, p.attempts, ARRAY(
            SELECT ct.topic_id FROM card_topics ct
            WHERE (ct.user_id, ct.card_id, ct.content_hash) = (p.user_id, p.card_id, p.content_hash)
          ) AS topic_ids
          FROM card_placements p WHERE p.user_id = $1 AND p.card_id = ANY($2::text[])`, [owner, eligible]);
        if (rows.some(row => row.code === "dropped" && row.content_hash === guards.get(row.card_id)?.contentHash)) {
          throw new CoreError("revision_conflict");
        }
        const current = new Map(rows.map(row => [row.card_id, row]));
        const stale = new Set([...guards].filter(([id, { contentHash, offerState }]) => {
          if (skipped.has(id)) return false;
          const prior = current.get(id);
          return offerState !== undefined && cardOfferState(prior?.content_hash === contentHash ? prior : undefined) !== offerState;
        }).map(([id]) => id));
        if (stale.size === items.length) throw new CoreError("revision_conflict");
        const fresh = items.filter(({ cardId }) => !stale.has(cardId) && !skipped.has(cardId));
        const sources = new Map();
        if (fresh.some(({ newL1 }) => newL1)) {
          for (const id of eligible) {
            if (stale.has(id)) continue;
            const live = sourcesByCard.get(id);
            if (!live?.length) throw new CoreError("revision_conflict");
            for (const { id: memoryId, revision } of live) sources.set(memoryId, revision);
          }
        }
        const { createdTopics, topicIds } = await createTopics(query, owner, fresh, sources, uniqueTitleCardSources(
          [...guards].map(([cardId, { contentHash }]) => ({ cardId, contentHash }))));
        const placed = fresh.map(item => ({ cardId: item.cardId, topicIds: topicIds(item) }));
        let changed = createdTopics.length > 0;
        /** @type {Date | undefined} */
        let placedAt;
        for (const { cardId, topicIds } of placed) {
          const hash = guards.get(cardId)?.contentHash;
          const prior = current.get(cardId);
          const before = prior?.content_hash === hash ? prior : undefined;
          const status = topicIds.length ? "filed" : "unfiled";
          const attempts = before && before.status !== "failed" ? before.attempts : 0;
          if (status === "unfiled" && attempts >= topicMaxAttempts) {
            throw new CoreError("revision_conflict");
          }
          const retained = before?.status === "filed" ? before.topic_ids : [];
          const added = topicIds.filter(id => !retained.includes(id));
          const removed = retained.some(/** @param {string} id */ id => !topicIds.includes(id));
          if (status === "filed" && !added.length && !removed && before?.status === status) continue;
          await query(`DELETE FROM card_topics WHERE user_id = $1 AND card_id = $2
            AND (content_hash <> $3 OR NOT (topic_id = ANY($4::text[])) OR NOT (topic_id = ANY($5::text[])))`,
          [owner, cardId, hash, topicIds, retained]);
          if (added.length) {
            await query(`INSERT INTO card_topics (user_id, card_id, content_hash, topic_id, placed_at)
              SELECT $1, $2, $3, topic_id, $5 FROM unnest($4::text[]) AS topic_id`,
            [owner, cardId, hash, added, placedAt ??= new Date(now())]);
          }
          await query(`INSERT INTO card_placements (user_id, card_id, content_hash, status, attempts, placed_at)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (user_id, card_id) DO UPDATE SET content_hash = EXCLUDED.content_hash,
              status = EXCLUDED.status, code = NULL, placed_at = EXCLUDED.placed_at, attempts = EXCLUDED.attempts`,
          [owner, cardId, hash, status, attempts + Number(status === "unfiled"), placedAt ??= new Date(now())]);
          changed ||= added.length > 0 || removed;
        }
        if (changed) await advanceIndex(query, owner, run);
        return { placed, createdTopics,
          ...(skipped.size && { skipped: [...skipped] }),
          ...(stale.size && { stale: [...stale].map(cardId => ({ cardId, code: /** @type {const} */ ("revision_conflict") })) }) };
      });
    },

    async markCardsFailed(tx, scope, cardIds, code, observed) {
      const owner = personalOwner(tx, scope, true);
      if (!isErrorCode(code)) throw new CoreError("invalid_input");
      const ids = snapshotArray(cardIds, undefined, false).map(nonempty);
      const guards = observed && snapshotCardGuards(observed, ids);
      if (!ids.length) return;
      return runOperation(tx, async query => {
        let eligible = ids;
        let marked = false;
        if (guards) {
          const { rows } = await query(`SELECT c.id, c.content_hash, p.status, p.attempts,
            EXISTS (${MARKED_CARD_FACTS}) AS marked
            FROM document_cards c ${currentCardPlacementJoin}
            WHERE ${PERSONAL_CARD} AND ${LIVE_CARD} AND c.id = ANY($2::text[])
            ORDER BY c.id COLLATE "C" FOR UPDATE OF c`, [owner, ids]);
          eligible = rows.filter(row => {
            const guard = guards.get(row.id);
            return guard && guard.contentHash === row.content_hash &&
              (guard.offerState === undefined || cardOfferState(row) === guard.offerState);
          }).map(({ id }) => id);
          if (!eligible.length) return;
          marked = rows[0]?.marked === true;
        }
        try {
          if (marked || (!guards && await hasMarkedCardFacts(query, owner))) {
            const stamp = await cardVisibilityStamp(query, owner);
            /** @type {Set<string>} */
            const skipped = new Set();
            await readFileableCards(query, owner, eligible, undefined, { skipped, throwOnError: true });
            if (stamp !== await cardVisibilityStamp(query, owner)) return;
            eligible = eligible.filter(id => !skipped.has(id));
            if (!eligible.length) return;
          }
        } catch {
          return;
        }
        await query(`INSERT INTO card_placements (user_id, card_id, content_hash, status, code, attempts, placed_at)
          SELECT c.user_id, c.id, c.content_hash, 'failed', $3, 1, $4 FROM document_cards c
          WHERE ${PERSONAL_CARD} AND ${LIVE_CARD} AND c.id = ANY($2::text[])
          ORDER BY c.id COLLATE "C" FOR UPDATE OF c
          ON CONFLICT (user_id, card_id) DO UPDATE SET content_hash = EXCLUDED.content_hash,
            status = CASE WHEN card_placements.content_hash = EXCLUDED.content_hash AND card_placements.status = 'unfiled'
              THEN 'unfiled' ELSE EXCLUDED.status END,
            code = CASE WHEN card_placements.content_hash = EXCLUDED.content_hash AND card_placements.status = 'unfiled'
              THEN least((${unfiledFailureAttempts("card_placements")}) + 1, 3)::text || ':' || EXCLUDED.code
              ELSE EXCLUDED.code END,
            placed_at = EXCLUDED.placed_at,
            attempts = CASE WHEN card_placements.content_hash <> EXCLUDED.content_hash THEN 1
              WHEN card_placements.status = 'unfiled' THEN card_placements.attempts
              ELSE least(card_placements.attempts + 1, 3) END
          WHERE card_placements.content_hash <> EXCLUDED.content_hash OR card_placements.status IN ('failed', 'unfiled')`,
        [owner, eligible, code, new Date(now())]);
      });
    },

    async forCard(tx, scope, cardId) {
      const owner = personalOwner(tx, scope);
      const id = nonempty(cardId);
      return runOperation(tx, async query => {
        const { rows } = await query(`
          SELECT ct.topic_id, ct.card_id AS id, ct.content_hash FROM card_topics ct ${currentCardMemberJoin}
          JOIN topics t ON t.user_id = ct.user_id AND t.id = ct.topic_id AND t.level = 1
          WHERE ct.user_id = $1 AND ct.card_id = $2 ORDER BY ct.topic_id COLLATE "C"`, [owner, id]);
        return (await visibleCardRows(query, owner, rows)).map(({ topic_id }) => topic_id);
      });
    },

    async dropCard(tx, scope, cardId) {
      const owner = personalOwner(tx, scope, true);
      const id = nonempty(cardId);
      return runOperation(tx, async (query, run) => {
        const { rows } = await query(`DELETE FROM card_topics ct USING document_cards c
          WHERE ${PERSONAL_CARD} AND c.id = $2 AND (ct.user_id, ct.card_id) = (c.user_id, c.id)
          RETURNING ct.topic_id`, [owner, id]);
        await query(`INSERT INTO card_placements (user_id, card_id, content_hash, status, code, placed_at)
          SELECT c.user_id, c.id, c.content_hash, 'filed', 'dropped', $3 FROM document_cards c
          WHERE ${PERSONAL_CARD} AND ${LIVE_CARD} AND c.id = $2 FOR UPDATE OF c
          ON CONFLICT (user_id, card_id) DO UPDATE SET content_hash = EXCLUDED.content_hash,
            status = EXCLUDED.status, code = EXCLUDED.code, placed_at = EXCLUDED.placed_at,
            attempts = CASE WHEN card_placements.content_hash = EXCLUDED.content_hash AND card_placements.status <> 'failed'
              THEN card_placements.attempts ELSE 0 END
          WHERE card_placements.content_hash <> EXCLUDED.content_hash OR card_placements.code IS DISTINCT FROM EXCLUDED.code`,
        [owner, id, new Date(now())]);
        if (rows.length) await advanceIndex(query, owner, run);
        return { dropped: rows.length };
      });
    },
  };
  return Object.assign(placement, cardPlacement);
}
