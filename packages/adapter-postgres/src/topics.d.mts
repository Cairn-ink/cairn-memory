import type { FactMatchPolicy } from "../../core/src/index.mjs";
import type { TopicStore } from "../../core/src/ports/index.d.ts";
import type { Links } from "./document-card-rows.mjs";
import type { Query } from "./memory-rows.mjs";

export type PostgresTopicOptions = {
  textMarks?: boolean;
  now?: () => number;
  topicRetryAfterMs?: number;
  topicMaxAttempts?: number;
  hashSessionKey?: FactMatchPolicy["hashSessionKey"];
  fingerprintKeys?: import("./raw-visibility.mjs").RawReadOptions["fingerprintKeys"];
  /** For a store that one job makes for itself: see `createKeptFacts`. */
  keptFacts?: import("./index.mjs").KeptFacts;
  /** See the capture options. A memory of a saved document then stays in its topics, whatever else the document says. */
  wholeDocuments?: boolean;
  documentCards?: {
    readFileableCards(query: Query, owner: string, ids: readonly string[], sources?: Map<string, Links>,
      transient?: { skipped?: Set<string>; throwOnError?: boolean; originalCards?: Set<string>;
        originalHashes?: Map<string, string>; regroupCache?: import("./regroup-mask-cache.mjs").RegroupMaskCache }): Promise<Map<string, string>>;
  };
};

export function createPostgresTopicStore(options?: PostgresTopicOptions): TopicStore &
  Required<Pick<TopicStore, "forMemories" | "prepareRegroupMasks">>;
