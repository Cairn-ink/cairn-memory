import type { Capabilities, Capability } from "@cairn-ink/core";
import type { Namespace, QuantityLedgerStore, Scope } from "@cairn-ink/core/ports";
import type { AdapterFactory, OpenedAdapter } from "./factory.d.ts";

export type { AdapterFactory, JsonValue, OpenedAdapter, TestHarness } from "./factory.d.ts";

export type CaseContext = Omit<OpenedAdapter, "close"> & {
  adapter: OpenedAdapter["adapter"] & { readonly quantityLedger?: QuantityLedgerStore };
  vec(distance: number): number[];
  hash(text: string): Promise<string>;
  owner: string;
  otherOwner: string;
  scope(namespace: Namespace): Scope;
};

type CaseCapability = Capability | "proceduralTags";

type CaseRun = {
  needs: CaseCapability[];
  needsOff?: CaseCapability[];
  requests?: Partial<Capabilities>;
  /** A returned string is the reason an optional check was skipped. */
  run(ctx: CaseContext): Promise<void | string>;
};

export type ConformanceCase = CaseRun & {
  id: string;
  title: string;
  pending?: string;
  followUp?: CaseRun;
};

export declare const CASES: readonly ConformanceCase[];
export declare const PRIVACY_CASES: readonly ConformanceCase[];
/** Capture claims, finish decisions, and optional finish suppression positions. */
export declare const CAPTURE_CASES: readonly ConformanceCase[];
export declare const CAPTURE_CONTAINMENT_CASES: readonly ConformanceCase[];
export declare const ADMISSION_CASES: readonly ConformanceCase[];
export declare const IMPORT_TIME_CASES: readonly ConformanceCase[];
export declare const PRIVACY_MATCH_CASES: readonly ConformanceCase[];
export declare const LEGACY_PASSAGE_CASES: readonly ConformanceCase[];
export declare const SOURCE_FILTER_CASES: readonly ConformanceCase[];
export declare const CAPTURE_LATE_FORGET_CASES: readonly ConformanceCase[];
export declare const CAPTURE_DELETE_CASES: readonly ConformanceCase[];
export declare const FINISH_BINDING_CASES: readonly ConformanceCase[];
export declare const KEYED_DIGEST_CASES: readonly ConformanceCase[];
export declare const RETAINED_KEYED_DIGEST_CASES: readonly ConformanceCase[];
export declare const RATIONALE_CASES: readonly ConformanceCase[];
export declare const RETRIEVAL_WINDOW_CASES: readonly ConformanceCase[];
export declare const FENCE_INTENT_CASES: readonly ConformanceCase[];
export declare const TOPIC_CASES: readonly ConformanceCase[];
export declare const TOPIC_FOR_MEMORIES_CASES: readonly ConformanceCase[];
export declare const TOPIC_HOSTED_UNFILED_CASES: readonly ConformanceCase[];
export declare const RAW_CASES: readonly ConformanceCase[];
export declare const SPAN_LINEAGE_CASES: readonly ConformanceCase[];
export declare const RAW_LEDGER_CASES: readonly ConformanceCase[];
export declare const IMPORT_ARCHIVE_CASES: readonly ConformanceCase[];
export declare const PROVEN_FORK_CASES: readonly ConformanceCase[];
export declare const RELATION_CASES: readonly ConformanceCase[];
export declare const RELATION_HINT_CASES: readonly ConformanceCase[];
export declare const RELATION_NEAR_TARGET_CASES: readonly ConformanceCase[];
export declare const RELATION_RESTORE_CASES: readonly ConformanceCase[];
export declare const RELATION_JUDGE_CASES: readonly ConformanceCase[];
export declare const TOPIC_CARD_CASES: readonly ConformanceCase[];
export declare const DOCUMENT_CARD_AMENDMENT_CASES: readonly ConformanceCase[];
export declare const DOCUMENT_CARD_LINK_CASES: readonly ConformanceCase[];
export declare const DOCUMENT_CARD_FOR_MEMORIES_CASES: readonly ConformanceCase[];
export declare const CONTEXT_READ_COMPACT_V2_CASES: readonly ConformanceCase[];
export declare const DOCUMENT_CARD_PURGE_CASES: readonly ConformanceCase[];
export declare const DOCUMENT_CARD_CORRECTION_PRIVACY_CASE: ConformanceCase;
export declare const CAPTURE_DOCUMENT_CARD_CASES: readonly ConformanceCase[];
export declare const CAPTURE_DOCUMENT_AMENDMENT_CASES: readonly ConformanceCase[];
export declare const CAPTURE_QUANTITY_LEDGER_CASES: readonly ConformanceCase[];
export declare const CAPTURE_DOCUMENT_FORGET_CASES: readonly ConformanceCase[];
export declare const TOPICS_FOR_CARDS_CASES: readonly ConformanceCase[];
export declare const DELIVERY_VISIBILITY_CASES: readonly ConformanceCase[];
export declare const RECEIPT_WITHHELD_CASES: readonly ConformanceCase[];
export declare const RECEIPT_ROLE_CASES: readonly ConformanceCase[];
export declare const RECEIPT_ROLE_READ_PATH_CASES: readonly ConformanceCase[];
export declare const RECEIPT_STATEMENT_CASES: readonly ConformanceCase[];
export declare const DURABLE_DELETE_CASES: readonly ConformanceCase[];
export declare const COMMITTED_INDEX_CASES: readonly ConformanceCase[];
export declare const PROCEDURAL_TAG_CASES: readonly ConformanceCase[];
export declare const RECEIPT_ID_CASES: readonly ConformanceCase[];
/** Returns the skip reason, or null on success. Failures reject. */
export declare function runCase(factory: AdapterFactory, testCase: ConformanceCase): Promise<string | null>;
