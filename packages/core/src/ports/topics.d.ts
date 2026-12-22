import type { ErrorCode } from "../errors.mjs";
import type { NewPlacementTopic, PlacementProposal } from "../topics/proposal.mjs";
import type { RegroupMaskPreparation } from "../topics/regroup.mjs";
import type { Revision, Scope } from "./common.d.ts";
import type { Tx } from "./unit-of-work.d.ts";

export interface Topic {
  id: string;
  level: "L1" | "L2";
  /** At most 120 code points. Null when any title source is no longer current at its recorded revision. */
  title: string | null;
  /** L2 has no parents. L1 can name up to three existing L2 parents at creation, plus newly created L2 parents. */
  parentIds: string[];
}

/** Null represents the first offer. A number records remaining memory offers or completed unfiled
 * card attempts. Omit the state when the store or caller does not participate in offer guarding. */
interface TopicOfferGuard {
  offerState?: number | null;
}

export interface TopicMemoryGuard extends TopicOfferGuard {
  memoryId: string;
  revision: Revision;
}

/** The exact content version eligible for card placement. */
export interface TopicCardGuard {
  cardId: string;
  contentHash: string;
}

export interface TopicCardPlacementGuard extends TopicCardGuard, TopicOfferGuard {}

interface PendingTopicCard extends TopicCardPlacementGuard {
  /** The card's current title sources, using the same predicate as apply. */
  titleSources?: ReadonlyArray<{ id: string; revision: Revision }>;
}

/** A batch of up to five cards, each with up to three distinct existing L1 parents and an optional new L1. */
export interface CardPlacementProposal {
  items: Array<{ cardId: string; parentIds: string[]; newL1?: NewPlacementTopic }>;
}

export interface TopicPage {
  cursor: string | null;
  limit: number;
}

/** Hosted pages use opaque, scope-, view- and revision-bound seek cursors. */
export interface HostedTopicPage extends TopicPage {
  projection: "hosted";
}

export type HostedTopicListItem = Topic & { memberCount: number; newestMemberIds: string[] };

export interface TopicMemberPage {
  /** Present for a known topic. The title is null when no visible member remains. */
  topic?: Pick<Topic, "id" | "level" | "title">;
  items: Array<{ kind: "memory" | "card"; id: string; placedAtUs: bigint }>;
  nextCursor: string | null;
}

export interface HostedTopicMemberPage extends TopicMemberPage {
  topic: Pick<Topic, "id" | "level" | "title">;
  items: Array<{ kind: "memory"; id: string; placedAtUs: bigint }>;
}

export interface TopicTitleSource {
  memoryId: string;
  revision: Revision;
}

export type TopicTitleCardSource = { cardId: string; contentHash: string };

export interface TopicRegroupSnapshot {
  indexRevision: Revision;
  topics: Array<Omit<Topic, "level"> & { members: number; titleSources: TopicTitleSource[]; cardSources?: TopicTitleCardSource[] }>;
  islands: Array<Pick<Topic, "id" | "title"> & { topicIds: string[]; titleSources: TopicTitleSource[]; cardSources?: TopicTitleCardSource[] }>;
  modeBasis?: {
    islands: Array<{ id: string; named: boolean }>;
    topics: Array<{ id: string; named: boolean; parentIds: string[]; members: number }>;
  };
}

export interface TopicRegroupIslandName {
  title: string;
  topicIds: string[];
  nameFrom: string[];
}

/** Coverage records the topics and island aliases sent in a batch. Omitted means all eligible inputs. */
export type TopicRegroupProposal = { coveredTopicIds?: string[]; shownIslandIds?: string[] } & (
  | { mode: "join"; assignments: Array<{ topicId: string; islandIds: string[] }>; newIsland?: TopicRegroupIslandName }
  | { mode: "full"; islands: Array<TopicRegroupIslandName & { keepId: string | null }> });

/** Engine-side binding for the titles and their proofs at proposal time. */
export type BoundTopicRegroupProposal = TopicRegroupProposal & { titleEvidence: string };

export interface TopicRegroupCounts {
  topicsChanged: number;
  islandsCreated: number;
  islandsRenamed: number;
  islandsDeleted: number;
}

/** Both operations are required to support regrouping. */
export type TopicRegroupStore = Required<Pick<TopicStore, "regroupSnapshot" | "applyRegroup">>;

/** Optional under the placement capability. Every operation is scoped to a live transaction. */
export interface TopicStore {
  /** Personal scope (namespace null). Counts visible current memories. Pending includes a missing
   * current-revision outcome or a failure below the attempt cap, regardless of code and backoff. */
  memoryCounts?(tx: Tx, scope: Scope): Promise<TopicMemoryCounts>;
  /** Personal scope (namespace null). Counts visible current memories with a finished outcome at
   * their revision and no current-revision L1 membership. Limit 1–50. Seeks newest creation first,
   * then descending UTF-8 id. A change to the index revision or visible set throws cursor_stale.
   * Malformed cursors or cursors for another owner or view throw invalid_cursor. */
  unfiled?(tx: Tx, scope: Scope, query: TopicPage): Promise<UnfiledTopicPage>;
  /** Oldest current memories due for placement, including an eligible re-offer of an unfiled outcome.
   * Codes of kind retryable and model_timeout share the host's retry delay and attempt cap.
   * The defaults are a 1-hour delay and 3 failed attempts. Limit 1–5.
   * Include offer state for guarded writes when requested and supported. */
  pending(tx: Tx, scope: Scope, query: { limit: number; includeOfferState?: boolean }): Promise<TopicMemoryGuard[]>;
  /** Includes empty topics. A change to the owner's index revision invalidates earlier cursors. */
  catalog(tx: Tx, scope: Scope, query: TopicPage): Promise<{
    items: Topic[];
    nextCursor: string | null;
    exhausted: boolean;
    indexRevision: number;
  }>;
  /** The number catalog returns as indexRevision in the same transaction, for the same scopes and with the
   * same scope errors. Reads no topics, memories, cards, or facts, evaluates no visibility, and says nothing
   * about hidden content. Use catalog when topics or ownerMarked are needed.
   * MemoryStore.indexRevision is not a substitute. A store can keep a separate topic counter that only this
   * number includes. */
  indexRevision?(tx: Tx, scope: Scope): Promise<Revision>;
  /**
   * Replaces memberships atomically and records unfiled outcomes at the guarded revision.
   * A stale index fails with topic_index_moved. A stale memory revision fails with revision_conflict.
   * A changed offer state omits that memory from the write and reports it in stale.
   * If every offer is stale, the call fails with revision_conflict.
   * Each new topic binds its title to the memory ids and revisions that pass the guards.
   */
  applyPlacement(tx: Tx, scope: Scope, basedOn: { memoryRevisions: TopicMemoryGuard[]; indexRevision: number },
    proposal: PlacementProposal): Promise<{
      placed: Array<{ memoryId: string; topicIds: string[] }>;
      createdTopics: Topic[];
      stale?: Array<{ memoryId: string; code: "revision_conflict" }>;
    }>;
  /** Reads the entire scoped map, with current member counts and visible L1 title evidence. */
  regroupSnapshot?(tx: Tx, scope: Scope): Promise<TopicRegroupSnapshot>;
  /** Prepares a scoped batch of masked verdicts in a live transaction before validation. */
  prepareRegroupMasks?(tx: Tx, scope: Scope, snapshot: TopicRegroupSnapshot): Promise<RegroupMaskPreparation>;
  /** Checks the owner index and the shown title evidence under the write lock and atomically applies a regroup.
   * Only visible L1s may receive replacement parents or supply title evidence.
   * A join only adds parents to unparented topics. Omitted join assignments stay unparented.
   * A no-op leaves the index revision unchanged. */
  applyRegroup?(tx: Tx, scope: Scope, indexRevision: Revision, proposal: BoundTopicRegroupProposal): Promise<TopicRegroupCounts>;
  /** Records the original failure code at each memory's current revision, even if the index has moved.
   * The batch leaves items pending without a receipt when its freshness check or apply detects a moved index.
   * Supplied guards identify the same memories and skip any changed revision or observed offer state.
   * A guard mismatch is a silent skip and the method resolves without writing for that memory.
   * With guardsOnly, the store must not re-read a card's source evidence (its linked memories and their proofs).
   * Checks on the memory's own current row still apply, including revision, offer state, liveness, and visibility. */
  markFailed(tx: Tx, scope: Scope, memoryIds: readonly string[], code: ErrorCode,
    guards?: readonly TopicMemoryGuard[], options?: { guardsOnly?: boolean }): Promise<void>;
  /** Oldest unhidden, untombstoned cards in this exact scope with no outcome at their content hash.
   * All linked source memories must be current at their recorded revisions.
   * A stale card is not placed until it is re-routed.
   * Uses the same retry delay and cap as pending. Eligible unfiled retries follow new and failed cards.
   * Limit 1–5. Returns [] without documentCards. Restrict to cardIds before applying the limit
   * when rechecking a batch. Include title-source evidence and offer state only when requested.
   * Stores that support mask-aware placement omit transient hides before counting the limit.
   */
  pendingCards(tx: Tx, scope: Scope, query: {
    limit: number; cardIds?: readonly string[]; includeTitleSources?: boolean; includeOfferState?: boolean;
  }): Promise<PendingTopicCard[]>;
  /** Atomically creates proposed topics and replaces memberships at the guarded hashes.
   * A stale index fails with topic_index_moved.
   * An invisible card, changed hash, or parent outside the scope's existing L1 topics fails with revision_conflict.
   * Changed offers are handled like applyPlacement. Reapplying identical filed memberships is
   * idempotent. An unfiled outcome alone does not advance the index. Topic creation and membership
   * changes advance it once. */
  applyCardPlacement(tx: Tx, scope: Scope, basedOn: { cards: TopicCardPlacementGuard[]; indexRevision: number },
    proposal: CardPlacementProposal): Promise<{
      placed: Array<{ cardId: string; topicIds: string[] }>;
      createdTopics: Topic[];
      stale?: Array<{ cardId: string; code: "revision_conflict" }>;
      /** Guards that reached a transient hide during apply. Their state stays pending. */
      skipped?: string[];
    }>;
  /** Records the original code at each card's current hash using the same index-move and retry rules as markFailed.
   * Supplied guards identify the same cards and skip any changed hash or observed offer state.
   * A guard mismatch is a silent skip and the method resolves without writing for that card.
   * When the receipt check excludes a source, source_excluded takes precedence for the excluded card.
   * Stores with mask-aware placement leave transiently hidden cards pending without recording a failure.
   * With guardsOnly, the store must not re-read a card's source evidence (its linked memories and their proofs)
   * except to check for a transient hide. If that check cannot complete, nothing is recorded for the card.
   * Checks on the card's own current row still apply, including content hash, offer state, and liveness. */
  markCardsFailed(tx: Tx, scope: Scope, cardIds: readonly string[], code: ErrorCode,
    guards?: readonly TopicCardPlacementGuard[], options?: { guardsOnly?: boolean }): Promise<void>;
  /** Returns memberships only while the card and its sources are visible at their recorded versions. */
  forCard(tx: Tx, scope: Scope, cardId: string): Promise<string[]>;
  /**
   * Batch L1 topic annotations. A row requires a placement outcome and a visible card in scope
   * at the outcome's recorded content hash, using the visibility rule of `forCard` and `members`.
   * Visible outcomes without topics return `topics: []`. Unknown, foreign, hidden and tombstoned
   * cards yield no row. Rows follow first occurrence and topics follow `forCard` order.
   * A title is null when any title source is no longer current at its recorded revision.
   * Accepts 1–100 ids, including duplicates in the limit. Other sizes throw `invalid_input`.
   * The adapter copies the scope once at entry and snapshots the caller array before reading state.
   */
  forCards?(tx: Tx, scope: Scope, cardIds: readonly string[]): Promise<
    Array<{ cardId: string; topics: Array<{ id: string; title: string | null }> }>
  >;
  /** Forget step. The host must drop memberships in the same transaction as every card hide or tombstone. */
  dropCard(tx: Tx, scope: Scope, cardId: string): Promise<{ dropped: number }>;
  /** Topics with visible members. L2 counts distinct members across its L1 children
   * at their latest placement. newestMemberIds contains up to three memory IDs.
   * The hosted projection omits cards and orders by memory count descending then
   * topic ID ascending, using the hosted database collation in Postgres.
   * The default includes cardCount when documentCards is enabled. */
  list(tx: Tx, scope: Scope, query: HostedTopicPage & { level?: Topic["level"] }): Promise<{
    items: HostedTopicListItem[];
    nextCursor: string | null;
  }>;
  list(tx: Tx, scope: Scope, query: TopicPage & {
    level?: Topic["level"]; projection?: "hosted";
  }): Promise<{
    items: Array<HostedTopicListItem & { cardCount?: number }>;
    nextCursor: string | null;
  }>;
  /** The hosted projection returns the visible title and only memories. It checks
   * topic existence in scope before decoding the cursor and throws not_found for
   * unknown or invalid IDs. Members seek by placement microseconds and ID, both descending. */
  members(tx: Tx, scope: Scope, topicId: string, query: HostedTopicPage): Promise<HostedTopicMemberPage>;
  /** Newest placement first, then descending UTF-8 id, with memory before card on an identical id and time. */
  members(tx: Tx, scope: Scope, topicId: string, query: TopicPage & { projection?: "hosted" }): Promise<TopicMemberPage>;
  forMemory(tx: Tx, scope: Scope, memoryId: string): Promise<string[]>;
  /**
   * One batch query for L1 topic annotations. Callers skip annotations if this method is absent.
   * A row requires a placement outcome and a current, visible memory in scope at the outcome's
   * recorded revision, using the same visibility rule as `forMemory` and `list`. A filed or
   * unfiled outcome without topics returns `topics: []` if it meets that rule.
   * Unknown ids and ids from other owners or namespaces yield no row. Each id yields at most
   * one row, in first-occurrence input order. Topics follow `forMemory` order, and a title is
   * null when any title source is no longer current at its recorded revision, as in `list` and `catalog`.
   * Accepts 1–100 ids, including duplicates in the limit. Other batch sizes throw `invalid_input`.
   */
  forMemories?(tx: Tx, scope: Scope, memoryIds: readonly string[]): Promise<
    Array<{ memoryId: string; topics: Array<{ id: string; title: string | null }> }>
  >;
  /**
   * Advances the owner's index revision once when it drops at least one membership or retires
   * at least one title source. A title becoming null can reorder `list` and `catalog`.
   * Memory erase covers the same changes through its existing index revision advance.
   */
  dropMemory(tx: Tx, scope: Scope, memoryId: string): Promise<{ dropped: number }>;
}

export interface TopicMemoryCounts {
  memoryCount: number;
  pending: number;
}

export interface UnfiledTopicPage {
  count: number;
  items: Array<{ id: string; revision: Revision; createdAtUs: bigint }>;
  nextCursor: string | null;
}

/** Hosted personal-memory reads implemented by the first-party topic stores. */
export type HostedTopicReads = Required<Pick<TopicStore, "memoryCounts" | "unfiled">>;
