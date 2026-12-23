import type { DocumentSentence, DocumentVector } from "../routing/index.mjs";
import type { DocumentCardVisibilityInput } from "../routing/visibility.mjs";
import type { ForgetFactTexts } from "./privacy.d.ts";
import type { ItemRef, Revision, Scope } from "./common.d.ts";
import type { ContextReadSet } from "./host.d.ts";
import type { LexicalCandidates, RetrievalScope, VectorCandidates } from "./retrieval.d.ts";
import type { Tx } from "./unit-of-work.d.ts";

export interface DocumentCardSession {
  client: string;
  /** Plain session id. Stores resolve hashed session keys internally. */
  sessionId: string;
}

export interface DocumentCardSourceMessage extends DocumentCardSession {
  messageId: string;
}

export interface DocumentCardAmendment {
  amendmentId: string;
  /** Capture session date in YYYY-MM-DD format. */
  date: string;
  sentence: string;
  sourceMessage: DocumentCardSourceMessage;
  quote: string;
}

export interface DocumentCardSentence extends Pick<DocumentSentence, "start" | "end"> {
  source: DocumentCardSourceMessage;
}

export interface DocumentCardStaleEntry {
  memoryId: string;
  replacementMemoryId: string;
}

export interface DocumentCardRecord {
  id: string;
  scope: Scope;
  /** Provenance recorded on insert and preserved on replacement. Omitted on legacy records. */
  readonly origin?: "router" | "import" | "manual";
  title: string;
  body: string;
  /** The title and the body as they were written, except for line ends and spaces at the end of a line. Core sets it when the body
   * differs from the one above. `title` is there when it differs too and converts exactly to the one above. A store returns and empties
   * both like `CaptureMessage.original`. When only the title is left, it returns the body above. `sentences` index into `body` above. */
  original?: { title?: string; body: string };
  contentHash: string;
  /** Source message time in milliseconds since the epoch, or null when unknown. */
  date: number | null;
  sourceMessage: DocumentCardSourceMessage;
  sourceMemories: ReadonlyArray<{ id: string; revision: Revision }>;
  sentences: readonly DocumentCardSentence[];
  stale: readonly DocumentCardStaleEntry[];
  /** Visible amendments in ascending date order, then insertion order for equal dates. */
  amendments: readonly DocumentCardAmendment[];
}

/** Authored cards can be written without a source message. Amendment history is managed by the store. */
export interface SourceLessDocumentCardRecord extends Omit<DocumentCardRecord, "origin" | "sourceMessage" | "amendments"> {
  readonly origin: "import" | "manual";
  sourceMessage: null;
}

/** The record set for stores that support both message-backed and source-less cards. */
export type StoredDocumentCardRecord = DocumentCardRecord |
  (SourceLessDocumentCardRecord & Pick<DocumentCardRecord, "amendments">);

type DocumentCardWrite<Card> = Card extends StoredDocumentCardRecord ? Omit<Card, "amendments"> : never;

/** Select exactly one kind of source, confined to the call's scope. */
export type DocumentCardHideSelector =
  | { sourceMemoryId: string; sourceMessage?: never; session?: never }
  | { sourceMessage: DocumentCardSourceMessage; sourceMemoryId?: never; session?: never }
  | { session: DocumentCardSession; sourceMemoryId?: never; sourceMessage?: never };

export interface DocumentCardHideOptions {
  /** Clear stored text and retain the ID and reason permanently. */
  purge?: boolean;
  /** Hide during forget while retaining the payload for a later definite purge. */
  retainText?: boolean;
}

export interface DocumentCardEmbedding {
  model: string;
  vector: DocumentVector;
}

export interface DocumentCardEmbeddingRef {
  scope: Scope;
  id: string;
  bodyRevision: Revision;
}

export type DocumentCardEmbeddingCursor = Pick<Scope, "namespace"> & Pick<DocumentCardEmbeddingRef, "id">;

/**
 * Optional (capability documentCards). All calls use the live Tx from UnitOfWork.
 * Each card insert or replacement, each hide call affecting at least one card or amendment,
 * and each markStale call advances the owner index revision once.
 * With placement enabled, the host drops topic memberships in the same transaction
 * as every hide or tombstone.
 */
export interface DocumentCardStore<Card extends StoredDocumentCardRecord = DocumentCardRecord> {
  /**
   * Runs inside the capture finish transaction. Idempotent on (id, contentHash).
   * Bind sourceMemories for a router card to the memories that capture wrote or
   * touched for its source message, or use documentCardMemoryLinks with receipts.
   * On recapture, union these bindings by id, keeping the highest revision. A
   * changed body may replace or drop a citation invalidated by an in-place text edit.
   * Use linkMemories to add bindings for the same content, or implement it within put.
   * Preserve the stored origin on replacement.
   * A hidden or tombstoned id returns "tombstoned" without writing anything.
   * Vectors supplied with a write are keyed by model. Amendment history is managed
   * through the amendment operations.
   */
  put(tx: Tx, scope: Scope, card: DocumentCardWrite<Card>, embedding?: DocumentCardEmbedding): Promise<{
    status: "inserted" | "unchanged" | "replaced" | "tombstoned";
  }>;
  /**
   * Insert in a short transaction after rechecking card and source visibility and pause generation.
   * An amendment id already recorded (including a hidden one) is unchanged. A hidden or
   * tombstoned card returns "hidden_card". Only insertion advances the owner index revision.
   */
  amend(tx: Tx, scope: Scope, cardId: string, amendment: DocumentCardAmendment): Promise<{
    status: "inserted" | "unchanged" | "hidden_card";
  }>;
  /** A purged amendment retains its ID and reason, with its sentence and quote erased. */
  hideAmendment(tx: Tx, scope: Scope, cardId: string, amendmentId: string, reason: string, options?: { purge?: boolean }): Promise<void>;
  /**
   * Uses the live Tx to union links into sourceMemories by id, keeping the highest revision.
   * Preserve corrected citations for the current body revision so re-linking cannot restore delivery.
   * A change returns "linked" and advances the owner index revision once. A union
   * with no change returns "unchanged". A hidden or tombstoned card returns
   * "tombstoned" without writing. An unknown id returns "not_found".
   * Allows a later capture to add links for receipts citing the same message
   * while put stays idempotent on (id, contentHash). A host may implement this in put.
   */
  linkMemories(tx: Tx, scope: Scope, cardId: string, links: DocumentCardRecord["sourceMemories"]): Promise<{
    status: "linked" | "unchanged" | "tombstoned" | "not_found";
  }>;
  /** Hiding a card also hides all of its amendments. */
  hide(tx: Tx, scope: Scope, cardId: string, reason: string): Promise<void>;
  /**
   * A sourceMessage or session selector also hides amendments with a matching source.
   * Purge uses stored bindings, including entries excluded by the reader and prior hides
   * that retained text. Physically erase the card title, body, `original`, sentences, and
   * amendment payloads. Reads exclude the tombstone and put of the same ID returns "tombstoned".
   * With neither option set, use the adapter's ordinary hide behaviour. Purge takes
   * precedence over retainText.
   * `hidden` counts newly hidden cards plus newly hidden amendments. The owner index
   * revision advances once if the call hides at least one card or amendment.
   */
  hideWhere(tx: Tx, scope: Scope, selector: DocumentCardHideSelector, reason: string, options?: DocumentCardHideOptions): Promise<{ hidden: number }>;
  /** Tombstone the stored payload of a card confirmed by the erasure assessment. */
  purgeById?(tx: Tx, scope: Scope, cardId: string, reason: string): Promise<void>;
  /**
   * Erasure assessment for purge-aware hosts. Load live read inputs inside the forget
   * transaction, including entries hidden with retainText. Omit selectors to scan the scope.
   * Report sourceWithheld as null when source proof is missing. A suppressed memory
   * state and an amendment's sourceWithheld:true each require a definite block.
   * Use only scoped forget facts identified by the supplied fact IDs. These IDs are
   * returned by the action's writes, including replays of an existing incarnation.
   */
  /** True when listForPurge uses the in-memory `forgetTexts` action field. Forget passes the field only then. */
  readonly acceptsForgetTexts?: boolean;
  listForPurge?(tx: Tx, scope: Scope, selectors?: readonly DocumentCardHideSelector[],
    action?: { actionId: string; factIds: readonly string[]; forgetTexts?: ForgetFactTexts }): Promise<Array<{
    cardId: string;
    /** Null when a selector matched only an amendment. */
    input: DocumentCardVisibilityInput | null;
    amendments: readonly (Pick<DocumentCardAmendment, "amendmentId" | "sourceMessage"> & { sourceWithheld: boolean })[];
  }>>;
  /** Stores the changed memory and its replacement. Only a new pair advances the card generation and owner index revision. */
  markStale(tx: Tx, scope: Scope, cardId: string, entry: DocumentCardStaleEntry): Promise<void>;
  /**
   * Same read snapshot as the final visibility check. Returns visible cards and amendments only,
   * with amendments in ascending date order and insertion order for equal dates.
   */
  get(tx: Tx, scope: Scope, cardId: string): Promise<Card | null>;
  /** Same read snapshot, visibility, and amendment ordering as get. */
  list(tx: Tx, scope: Scope): Promise<Card[]>;
  /**
   * Read a bounded page in one snapshot using the Context Read card visibility
   * verdict and capture's all-origin embedding payload screen. Emit only cards
   * that pass both checks and lack a usable vector for the requested model,
   * dimensions, search-text version and content hash. Text is exactly
   * documentCardEmbeddingText(card). Count and skip remaining candidates whose
   * embedding text exceeds 8,176 UTF-8 bytes. The limit bounds cards examined,
   * so a page may be empty.
   * Order by namespace (null first), then by card ID, both in UTF-8 byte order.
   * Continue strictly after the last examined card with next until next is null.
   * Restart without after when the read set, model or dimensions change.
   */
  embeddingBacklog?(tx: Tx, readSet: ContextReadSet, options: {
    model: string;
    dimensions: number;
    limit: number;
    after?: DocumentCardEmbeddingCursor | null;
    /** Recheck at most one sweep page of previously selected IDs. */
    onlyCardIds?: readonly string[];
  }): Promise<{
    cards: Array<{ ref: DocumentCardEmbeddingRef; contentHash: string; text: string }>;
    next: DocumentCardEmbeddingCursor | null;
    skippedOverCap: number;
  }>;
  /**
   * Validate the model, dimensions and vector. In the same write transaction
   * load the current card and recheck Context Read visibility, capture's
   * embedding payload screen, and the final content hash and body revision.
   * Return hidden when visibility or payload withholding prevents storage.
   * Return stale for a missing or changed card.
   * Neither outcome writes a vector. No provider calls are made.
   */
  putEmbedding?(tx: Tx, scope: Scope, ref: DocumentCardEmbeddingRef, contentHash: string,
    embedding: DocumentCardEmbedding & { dimensions: number }): Promise<"stored" | "stale" | "hidden">;
  /**
   * One entry per ref in input order, computed from the live Tx's read snapshot.
   * Include the stored card fields, capture's canonical session key, every linked
   * memory's current state, and the whole-message Raw visibility verdict for
   * message-backed cards or applicable text facts and key for authored cards.
   * Participating stores return original source evidence with any optional transient
   * source disposition so placement can recheck cards that get and list omit.
   * Return null for invalid, out-of-scope, unknown, store-hidden, tombstoned, or
   * unresolvable refs. A bad ref does not fail the batch. Reject an ended Tx.
   * Provider refreshes can set requireRaw to false to allow stores without Raw.
   * During capture, newCard supplies Core's already screened input for a matching
   * ref only when no record exists. Existing records use the store's live evidence.
   * Card provider sends require a live visible verdict through this optional
   * method, even when get returned null. Without this method, Core skips card
   * provider work.
   */
  visibilityInputs?(tx: Tx, scope: Scope, refs: readonly ItemRef[],
    options?: { requireRaw?: boolean; newCard?: DocumentCardVisibilityInput; linkedCardProof?: "ref" | "page" }): Promise<Array<(DocumentCardVisibilityInput & {
      /** All verdict inputs come from this transaction's snapshot or fixed store-opening values. */
      snapshotOnly?: boolean;
      /** Stored card and body revisions from this snapshot, when available. */
      version?: { revision: Revision; bodyRevision: Revision };
    }) | null>>;
  /** Direct sourceMemories links for up to 64 memory IDs in the exact scope. Excludes hidden and tombstoned cards. */
  cardsForMemories?(tx: Tx, scope: Scope, memoryIds: readonly string[]): Promise<{ memoryId: string; cardId: string }[]>;
  /** Candidate pairs for up to 64 memory IDs and 24 card IDs in the exact scope.
   * Match a memory receipt's physical client and session to the primary Raw source of a card.
   * This lookup supplies associations only. Callers must qualify the cards before delivery.
   */
  cardsForMemorySessions?(tx: Tx, scope: Scope, memoryIds: readonly string[],
    cardIds: readonly string[]): Promise<{ memoryId: string; cardId: string }[]>;
}

export interface CardPlacementVisibility extends Pick<DocumentCardStore<StoredDocumentCardRecord>, "get" | "visibilityInputs"> {
  /** Whether this snapshot can supply masked card evidence for the scoped refs.
   * Allows placement to avoid supplementary evidence reads for original-only stores and scopes. */
  hasMaskedCardFacts?(tx: Tx, scope: Scope, refs: readonly ItemRef[]): Promise<boolean>;
}

/**
 * Optional (capability documentCardSearch). Both methods return only visible cards
 * within the RetrievalScope in the same read snapshot. Exclude hidden and tombstoned
 * cards. Each row has ref.type "card" and the card's namespace in ref.namespace.
 * Order vector rows by distance ascending, then updatedAtUs descending, then id
 * descending by UTF-8 bytes. Core uses the vector channel only when coverage.complete is true.
 */
export interface DocumentCardCandidates extends LexicalCandidates, VectorCandidates {
  /** Optional generation for index changes outside the ranked card pool. */
  stateToken?(tx: Tx, scope: RetrievalScope): Promise<string>;
}
