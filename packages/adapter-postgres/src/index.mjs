import { readVisibility as engineReadVisibility } from "./memory-visibility.mjs";
export { createPostgresUnitOfWork, query } from "./uow.mjs";
export { createPostgresFingerprintKeyProvider } from "./fingerprint-keys.mjs";
export { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";
export { readSourceKind, requireEmbedding, storedSourceKind } from "./memory-metadata.mjs";
export { applyMigrations } from "./migrate.mjs";
export { certifyPostgresLegacyTopicTitles } from "./certify-legacy-topic-titles.mjs";
export { lockOwnerForWrite } from "./uow.mjs";
export { denyForgetFactSources, reconcilePostgresForgottenSources } from "./reconcile-forgotten-sources.mjs";
export { canonicalDigests, factSlot } from "./facts.mjs";
export { legacySuppressionToFact, legacySuppressionsToFacts } from "./memory-visibility.mjs";
/**
 * Public: always frozen facts. Row-check decoding stays inside the engine's own units of work.
 * @param {Parameters<typeof engineReadVisibility>[0]} query @param {string} owner
 * @param {Parameters<typeof engineReadVisibility>[2]} [hashSessionKey] @param {Parameters<typeof engineReadVisibility>[3]} [cache]
 * @param {Parameters<typeof engineReadVisibility>[4]} [readFact]
 */
export function readVisibility(query, owner, hashSessionKey, cache, readFact) {
  return engineReadVisibility(query, owner, hashSessionKey, cache, readFact, false);
}
export { selectMemory } from "./memory-rows.mjs";
export { createPostgresSuppressionStore } from "./suppression-store.mjs";
export { createPostgresTopicStore } from "./topics.mjs";
export { createPostgresCapturePorts } from "./capture.mjs";
export { createPostgresRawPorts } from "./raw.mjs";
export { createPostgresMemoryStore } from "./memory-store.mjs";
export { createPostgresContextReadStore } from "./context-read.mjs";
export { createHostedContextRead, formatHostedCompactContext } from "./hosted-context-read.mjs";
export { backfillPostgresHostedDigests, createPostgresDigestGate } from "./digest-gate.mjs";
export { createPostgresMemoryCandidates } from "./memory-candidates.mjs";
export { createPostgresRawReads } from "./raw-read.mjs";
export { createRawVisibility } from "./raw-visibility.mjs";
export { createMaskedTextJudgment } from "./masked-judgment.mjs";
export { createPostgresMemoryReads } from "./memory-read.mjs";
export { createPostgresPauseStore } from "./pause-store.mjs";
export { createPostgresSupersessionStore } from "./supersession-store.mjs";
export { createPostgresConflictEdgeStore } from "./conflict-edge-store.mjs";
export { createPostgresQuantityLedgerStore } from "./quantity-ledger.mjs";
export { createPostgresHostWriteHookPort } from "./host-write-hooks.mjs";
export { createPostgresDocumentCardStore } from "./document-cards.mjs";
export { createPostgresDocumentCardCandidates } from "./document-card-candidates.mjs";
export { createPostgresImportStore } from "./undo-import.mjs";
export { createPostgresRawCorrectionStore } from "./raw-corrections.mjs";
export { advanceTextMarkWork, listTextMarkWorkOwners } from "./text-mark-work.mjs";
