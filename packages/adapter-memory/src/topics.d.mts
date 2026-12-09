import type { Capabilities, ErrorCode } from "@cairn-ink/core";
import type { HostedTopicReads, Revision, Topic, TopicTitleCardSource, TopicRegroupStore, TopicStore } from "@cairn-ink/core/ports";
import type { createFactMatcher } from "./fact-match.mjs";
import type { MemoryAdapterOptions } from "./index.d.mts";
import type { State, createUnitOfWork } from "./unit-of-work.mjs";

export type StoredTopic = Topic & { title: string; cardSources?: TopicTitleCardSource[]; cardSourcesRetired?: boolean; sources: Array<{ memoryId: string; revision: Revision }> };
export type Outcome = { revision: Revision; memberships: Map<string, bigint>; reoffers?: number };
export type CardOutcome = {
  contentHash: string;
  memberships: Map<string, bigint>;
  status?: "filed" | "unfiled" | "dropped";
  unfiled?: { attempts: number; placedAtMs: number };
};
export type Failure = { code: ErrorCode; attempts: number; failedAtMs: number };
export type TopicState = {
  topics: Map<string, StoredTopic>;
  outcomes: Map<string, Outcome>;
  failures: Map<string, Failure & { revision: Revision }>;
  cardOutcomes: Map<string, CardOutcome>;
  cardFailures: Map<string, Failure & { contentHash: string }>;
};

export function certifyLegacyTopicTitles(topics: State["topics"]): State["topics"];
export function retireCardTitles(state: State, namespace: import("@cairn-ink/core/ports").Namespace, cardId: string): void;
export function dropCardMemberships(state: State, namespace: import("@cairn-ink/core/ports").Namespace,
  cardId: string): number;
export function dropCardPlacement(state: State, namespace: import("@cairn-ink/core/ports").Namespace,
  cardId: string): void;

type CardVisibility = ReturnType<typeof import("./retrieval.mjs").createCardVisibility>;

/** Returns the memory TopicStore with the default and hosted read overloads. */
export function createTopicStore(port: ReturnType<typeof createUnitOfWork>["port"],
  flags: Capabilities, newId: () => string, now: () => number, matchFacts: ReturnType<typeof createFactMatcher>,
  options: Pick<MemoryAdapterOptions, "topicRetryAfterMs" | "topicMaxAttempts">,
  cardVisible: ((...args: Parameters<CardVisibility>) => ReturnType<CardVisibility>) &
    Partial<Pick<CardVisibility, "forScope" | "dispositionForScope">>,
  maskedTopicSourceReader?: ReturnType<typeof import("./raw.mjs").createRawPorts>["maskedTopicSourceReader"]):
  TopicStore & HostedTopicReads & TopicRegroupStore;
