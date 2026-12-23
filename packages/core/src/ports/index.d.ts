export type * from "./common.d.ts";
export type * from "./host-write-hooks.d.ts";
export type * from "./unit-of-work.d.ts";
export type * from "./model.d.ts";
export type * from "./capture.d.ts";
export type * from "./document-card.d.ts";
export type * from "./memory-store.d.ts";
export type * from "./procedural-tag.d.ts";
export type * from "./retrieval.d.ts";
export type * from "./privacy.d.ts";
export type * from "./host.d.ts";
export type * from "./topics.d.ts";
export type * from "./rationale.d.ts";
export type * from "./imports.d.ts";
export type * from "./raw-corrections.d.ts";

import type { Capabilities } from "../capabilities.mjs";
import type { CaptureClaim, CaptureFinish, CausalStream, RawCapture, SourceFilter, StagedEvidence } from "./capture.d.ts";
import type { DocumentCardCandidates, DocumentCardRecord, DocumentCardStore, StoredDocumentCardRecord } from "./document-card.d.ts";
import type { ConflictEdgeStore, MemoryStore, SupersessionStore } from "./memory-store.d.ts";
import type { HydrateItems, LexicalCandidates, ListRawMessages, ListRecent, RawCandidates, ReadSnapshot, RelationSource, VectorCandidates, VisibilityFence } from "./retrieval.d.ts";
import type { FingerprintKeyProvider, ForgetLog, PauseStore, RawStore, SessionLineageStore, SpanLineageStore, SuppressionStore } from "./privacy.d.ts";
import type { ProceduralTagStore } from "./procedural-tag.d.ts";
import type { RationaleEdgeStore, RationaleSourceText } from "./rationale.d.ts";
import type { RawCorrectionStore } from "./raw-corrections.d.ts";
import type { TopicStore } from "./topics.d.ts";
import type { UnitOfWork } from "./unit-of-work.d.ts";
import type { QuantityLedgerStore } from "./quantity-ledger.d.ts";

export type * from "./quantity-ledger.d.ts";

/**
 * Everything a storage adapter provides. Optional members must be present exactly when
 * the matching capability flag is true (the conformance kit checks this).
 */
export interface StorageAdapter<Card extends StoredDocumentCardRecord = DocumentCardRecord> {
  readonly name: string;
  readonly capabilities: Capabilities & Readonly<{
    proceduralTags?: boolean;
    hostWriteHooks?: boolean;
    receiptAttachAdvancesRevision?: boolean;
    /** The store keeps `CaptureMessage.original` beside `content`. Without it, core does not pass it. */
    originalText?: boolean;
  }>;
  readonly uow: UnitOfWork;
  readonly hostWriteHookPort?: import("./host-write-hooks.d.ts").HostWriteHookPort;
  /** Storage has durable source denials. Capture wrappers must forward the model veto. */
  readonly durableSourceDenials?: boolean;
  readonly capture: CaptureClaim & CaptureFinish & SourceFilter;
  readonly imports?: import("./imports.d.ts").ImportStore;
  readonly memories: MemoryStore;
  readonly suppressions: SuppressionStore;
  readonly pause: PauseStore;
  readonly keys: FingerprintKeyProvider;
  readonly lexical: LexicalCandidates;
  readonly fence: VisibilityFence;
  readonly snapshot: ReadSnapshot;
  readonly hydrate: HydrateItems;
  readonly receiptRoles?: import("./host.d.ts").ReceiptRoleStore;
  readonly recent: ListRecent;
  readonly vector?: VectorCandidates; // semanticRetrieval
  readonly raw?: RawCapture & RawCandidates & RawStore & ListRawMessages; // rawArchive
  readonly rawCorrections?: RawCorrectionStore; // rawCorrections
  readonly sessionLineage?: SessionLineageStore; // sessionLineage
  readonly spanLineage?: SpanLineageStore; // spanLineage
  readonly staged?: StagedEvidence; // stagedEvidence
  readonly placement?: TopicStore; // placement
  readonly rationale?: RationaleEdgeStore; // rationaleEdges
  readonly rationaleSourceText?: RationaleSourceText; // local discovery for rationaleEdges
  readonly relations?: RelationSource; // relations
  readonly causal?: CausalStream; // orderedCapture
  readonly supersession?: SupersessionStore; // supersession
  readonly conflicts?: ConflictEdgeStore; // conflictEdges
  readonly forgetLog?: ForgetLog; // forgetLog
  readonly documentCards?: DocumentCardStore<Card>; // documentCards
  readonly documentCardCandidates?: DocumentCardCandidates; // documentCardSearch
  readonly quantityLedger?: QuantityLedgerStore; // quantityLedger
  readonly inspect?: import("./host.d.ts").InspectStore; // inspect
  readonly proceduralTags?: ProceduralTagStore; // proceduralTags
}
