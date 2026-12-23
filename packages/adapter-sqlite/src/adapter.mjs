import { assertAdapterCapabilities, capabilities, CoreError } from "@cairn-ink/core";
import { amendmentSourceCheck, assertCaptureCardSources, createCapturePorts } from "./capture.mjs";
import { createContextLexical } from "./context-lexical.mjs";
import { createContextRawRead, reconcileRawInventory } from "./context-raw-read.mjs";
import { createContextCardVector, createContextReadStore } from "./context-read.mjs";
import { contextDeadline, contextEpochs } from "./context-read-state.mjs";
import { cardSourceConflictKey, createCardVisibility, visibleCardRefs } from "./document-card-visibility.mjs";
import { createDocumentCards } from "./document-cards.mjs";
import { handleWriteRejections } from "./errors.mjs";
import { createIndexRevisions } from "./index-revisions.mjs";
import { anchorsVisible, createInspectStore, receiptProjector } from "./inspect.mjs";
import { withMaskRead } from "./masked-read.mjs";
import { createRelationStores } from "./memory-relations.mjs";
import { createMemoryStore } from "./memories.mjs";
import { migratedCaptureControls } from "./migrate/capture-controls.mjs";
import { createMigratedRawPolicy } from "./migrate/raw-privacy.mjs";
import { createPlacementVisibility, createTitleScrubber } from "./placement-visibility.mjs";
import { createPauseStore } from "./pause.mjs";
import { validateLimit } from "./placement-input.mjs";
import { createProceduralTagStore } from "./procedural-tags.mjs";
import { createRawStore } from "./raw.mjs";
import { createRawLineage, createSpanLineage } from "./raw-lineage.mjs";
import { createRawReads } from "./raw-read.mjs";
import { createReceiptReadSafety } from "./receipt-read-safety.mjs";
import { createMemoryVectorProbe, createRetrievalPorts, createVectorCache } from "./retrieval.mjs";
import { openStorage } from "./schema/open.mjs";
import { createSuppressionStore, sessionHasher } from "./suppressions.mjs";
import { clearCardPlacement } from "./topic-card-placement.mjs";
import { createTopicStore } from "./topics.mjs";

/** @import { CallOptions, ContextReadSet, Scope } from "@cairn-ink/core/ports" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @typedef {{ now?: () => number, monotonicMs?: () => number, legacyInspectPlacements?: boolean,
 * capabilities?: { contextRead?: boolean, contextRawRead?: boolean, placement?: boolean, documentCards?: boolean,
 * supersession?: boolean, conflictEdges?: boolean, semanticRetrieval?: boolean } } & import("./topics.mjs").TopicOptions & import("./migrate/capture-controls.mjs").CaptureOptions} Options */

/** Opens the storage ports for a single installation database.
 * Enable semanticRetrieval when the caller stores memory embeddings and supplies query vectors.
 * @param {string} filename @param {Options} [options]
 */
export async function openSqliteAdapter(filename, options) {
  const storage = await openStorage(filename);
  try {
    return createSqliteAdapter(storage, options);
  } catch (error) {
    await storage.close();
    throw error;
  }
}

/** @param {Awaited<ReturnType<typeof openStorage>>} storage @param {Options} [options] */
export function createSqliteAdapter({ uow, port, close, sessionHashKey, legacyRawHashing, controls,
  preserveArrivalRefusal, watchVectorChanges, supportsCardVectors, supportsTopicTitleProvenance, identityForFind },
  { now, localAuthority, monotonicMs = () => performance.now(), capabilities: requested, legacyInspectPlacements, ...topicOptions } = {}) {
  const { topicMaxAttempts = 3 } = topicOptions;
  validateLimit(topicMaxAttempts, 3);
  const flags = capabilities({ rawArchive: true, rawSpans: true, rawWindowHide: true, spanLineage: true, inspect: true,
    contextRead: requested?.contextRead ?? false, contextRawRead: requested?.contextRawRead ?? false,
    documentCards: requested?.documentCards ?? false,
    placement: supportsTopicTitleProvenance && requested?.placement === true, supersession: requested?.supersession ?? false,
    conflictEdges: requested?.conflictEdges ?? false, semanticRetrieval: requested?.semanticRetrieval ?? false,
    embeddingRequiredOnInsert: false, receiptAttachAdvancesRevision: true, proceduralTags: true });
  if (flags.contextRawRead && !flags.contextRead) throw new CoreError("capability_unavailable");
  const hashSessionKey = sessionHasher(sessionHashKey, legacyRawHashing);
  /** @type {((db: Connection, owner: string, textScope?: Scope, atOnce?: boolean) => void) | undefined} */
  const eraseWithheldSourceVectors = supportsCardVectors ? (db, owner, textScope, atOnce) => {
    index.checkHiding(db, (db, textScopes) => {
      cards.eraseWithheldSourceVectors(db, owner, textScopes);
      cardVector?.clear();
    }, textScope, atOnce);
  } : undefined;
  const migratedRaw = legacyRawHashing ?
    createMigratedRawPolicy(sessionHashKey, hashSessionKey, controls?.evidence.localRawPrivacy === true,
      eraseWithheldSourceVectors) : undefined;
  const captureControls = controls || localAuthority ? migratedCaptureControls(controls, localAuthority) : undefined;
  const index = createIndexRevisions(uow, port);
  const lineage = createRawLineage(sessionHashKey, hashSessionKey, migratedRaw);
  const receiptReadSafety = createReceiptReadSafety(hashSessionKey, lineage, migratedRaw);
  const visibility = createPlacementVisibility(hashSessionKey, receiptReadSafety, migratedRaw);
  const scrubTitles = createTitleScrubber(visibility);
  const cardVisibility = createCardVisibility(hashSessionKey, receiptReadSafety, visibility, migratedRaw, captureControls);
  // Privacy operations continue to cover disk-resident cards when the port is disabled.
  const cards = createDocumentCards(port, index, cardVisibility, now ?? Date.now, monotonicMs, clearCardPlacement, supportsCardVectors,
    migratedRaw && hashSessionKey, () => cardVector?.clear(), amendmentSourceCheck(hashSessionKey), assertCaptureCardSources);
  const documentCards = flags.documentCards ? handleWriteRejections(
    /** @type {Required<typeof cards.store>} */ (cards.store),
    ["put", "linkMemories", "amend", "hideAmendment", "hide", "hideWhere", "purgeById", "markStale",
      ...(supportsCardVectors ? /** @type {const} */ (["putEmbedding"]) : [])]) : undefined;
  const loadCards = documentCards && cards.visibilityInputs;
  // A write that reads the stored card vectors gets them after the check that it owes.
  /** @type {Port} */
  const vectorPort = (tx, owner, options, body) => port(tx, owner, options, db => {
    index.settleHiding(db, tx);
    return body(db);
  });
  const cardVector = supportsCardVectors && flags.contextRead && loadCards ? createContextCardVector(vectorPort, loadCards, monotonicMs) : undefined;
  const placement = flags.placement ? handleWriteRejections(createTopicStore(port, index, visibility, now ?? Date.now, topicOptions,
    controls !== undefined, flags.documentCards ? cardVisibility : undefined),
    ["applyRegroup", "applyPlacement", "markFailed", "dropMemory", "applyCardPlacement", "markCardsFailed", "dropCard"]) : undefined;
  const relations = createRelationStores(port, index, visibility);
  const supersession = flags.supersession ? handleWriteRejections(relations.supersession, ["record", "markHistorical", "restore"]) : undefined;
  const conflicts = flags.conflictEdges ? handleWriteRejections(relations.conflicts, ["insert", "invalidate"]) : undefined;
  const { raw, counters } = createRawStore(port, hashSessionKey, lineage, index, migratedRaw, captureControls, scrubTitles,
    cards.purgeSources, flags.documentCards, eraseWithheldSourceVectors, supportsCardVectors ? cards.checkCardVectors : undefined);
  const { reads, visibleRawRows } = createRawReads(port, hashSessionKey, sessionHashKey, migratedRaw, captureControls);
  // Keep migrated evidence readable by inspect even for hosts that have not
  // enabled the optional placement and relation mutation ports.
  const inspectFlags = legacyInspectPlacements || controls?.evidence.placementConversion === true
    ? { placement: true, supersession: true, conflictEdges: true } : flags;
  const inspect = { ...createInspectStore(port, hashSessionKey, receiptReadSafety, visibility, inspectFlags, legacyInspectPlacements,
    flags.documentCards ? cardVisibility : undefined),
    identityForFind };
  const proceduralTags = createProceduralTagStore(port, hashSessionKey, (db, scope, policy, id, anchors, maskedRead) =>
    withMaskRead(maskedRead, mode => anchorsVisible(db, scope, id, receiptProjector(db, scope, policy, receiptReadSafety, mode),
      anchors), null), index.markDirty, receiptReadSafety);
  const contextSources = flags.contextRawRead || (flags.contextRead && loadCards)
    ? createContextRawRead(port, hashSessionKey, sessionHashKey, lineage, receiptReadSafety, monotonicMs,
      migratedRaw, captureControls, loadCards && cardSourceConflictKey) : undefined;
  const rawContext = flags.contextRawRead ? contextSources?.raw : undefined;
  const contextRead = flags.contextRead ? createContextReadStore(uow, port, hashSessionKey, receiptReadSafety, inspect.identity,
    createContextLexical(port, hashSessionKey, sessionHashKey, monotonicMs, loadCards, undefined, receiptReadSafety), sessionHashKey, monotonicMs, rawContext,
    loadCards && contextSources?.documentCardAmendmentSource) : undefined;
  const vectorClock = () => performance.now();
  const vectorCache = flags.semanticRetrieval ? createVectorCache(uow, port, hashSessionKey, vectorClock) : undefined;
  const keys = { async userKey(/** @type {string} */ _owner) { return null; } };
  const adapter = {
    name: "sqlite",
    capabilities: flags,
    durableSourceDenials: true,
    uow: { run: index.run },
    capture: createCapturePorts(port, hashSessionKey, index, lineage, receiptReadSafety, keys, now, migratedRaw, captureControls,
      preserveArrivalRefusal),
    memories: createMemoryStore(port, hashSessionKey, index, receiptReadSafety, scrubTitles, cards.purgeErasedMemory,
      cardVisibility.recordReceiptWithdrawals, eraseWithheldSourceVectors),
    ...(placement && { placement }),
    ...(supersession && { supersession }),
    ...(conflicts && { conflicts }),
    ...(documentCards && { documentCards }),
    proceduralTags,
    inspect,
    ...(contextRead && { contextRead: { ...contextRead, identityForFind,
      memoryVectorsStoredForTarget: createMemoryVectorProbe(port, vectorCache, monotonicMs, hashSessionKey, receiptReadSafety),
      cardVectorsStored: cardVector?.cardVectorsStored ?? (async () => false),
      ...(cardVector && { cardVectorsStoredForTarget: cardVector.cardVectorsStoredForTarget }),
      ...(cardVector && { cardVector: cardVector.cardVector }) } }),
    ...(rawContext && {
      /** Advance the full-inventory checkpoint by one bounded upkeep pass.
       * @param {ContextReadSet} readSet @param {CallOptions} [options]
       */
      maintainContextRaw(readSet, options = {}) {
        return uow.run(readSet.owner, {}, tx => port(tx, readSet.owner, { write: true }, db =>
          reconcileRawInventory(db, readSet, contextEpochs(db, readSet), sessionHashKey, contextDeadline(options, monotonicMs), true)));
      },
    }),
    ...createRetrievalPorts(port, hashSessionKey, sessionHashKey, visibleRawRows, vectorCache, vectorClock, monotonicMs, receiptReadSafety,
      loadCards && ((tx, selection, refs) => visibleCardRefs(loadCards, tx, selection, refs))),
    raw: { ...raw, ...reads },
    spanLineage: createSpanLineage(port, hashSessionKey),
    counters,
    suppressions: createSuppressionStore(port, hashSessionKey, index.markDirty, migratedRaw, captureControls, scrubTitles,
      cards.purgeForgottenSpan, eraseWithheldSourceVectors),
    pause: createPauseStore(port),
    keys,
    hashSessionKey,
    async close() {
      // Searches keep no tokens once closing starts; the map is dropped again after the close, belt and braces.
      contextSources?.closeRawTokens();
      try { await close(); } finally { contextSources?.closeRawTokens(); }
      vectorCache?.close(); cardVector?.clear();
    },
  };
  assertAdapterCapabilities(adapter);
  if (vectorCache) {
    watchVectorChanges(vectorCache.prepareCommit);
    vectorCache.start();
  }
  return adapter;
}
