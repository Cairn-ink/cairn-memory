import type { HostedTopicReads, Scope, Topic, TopicTitleCardSource, TopicRegroupStore } from "@cairn-ink/core/ports";
import type { TopicStore } from "../../core/src/ports/topics.d.ts";
import type { createIndexRevisions } from "./index-revisions.mjs";
import type { PlacementVisibility, ScopedVisibility } from "./placement-visibility.mjs";
import type { Connection, Port } from "./storage-values.mjs";
import type { createTopicCardPlacement } from "./topic-card-placement.mjs";

export type TopicOptions = { topicRetryAfterMs?: number; topicMaxAttempts?: number };

export const MAX_ISLANDS: number;

export function createTopicStore(port: Port, index: ReturnType<typeof createIndexRevisions>,
  visibility: PlacementVisibility, now: () => number, options: TopicOptions, legacyFiling: boolean,
  cardVisibility?: Parameters<typeof createTopicCardPlacement>[2]): TopicStore & HostedTopicReads & TopicRegroupStore &
    Required<Pick<TopicStore, "prepareRegroupMasks">>;
export function topicMembershipReader(db: Connection, scope: Scope, visible: ScopedVisibility):
  (id: string) => string[] | null;
export function inspectTopics(db: Connection, scope: Scope, visible: ScopedVisibility, ids: string[],
  cardVisibility?: Parameters<typeof createTopicCardPlacement>[2]):
  () => Promise<Array<{ id: string; mocRevision: number; title: string | null }>>;
export function prepareTopicCatalog(db: Connection, scope: Scope, visible: ScopedVisibility,
  cardVisibility?: Parameters<typeof createTopicCardPlacement>[2], ids?: string[]):
  { topics: Topic[]; proofs: Map<string, TopicTitleCardSource[]>; verify(): Promise<void> };
