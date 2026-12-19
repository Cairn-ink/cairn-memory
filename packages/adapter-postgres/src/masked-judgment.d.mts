export declare const deliveryMaskFacts: typeof import("../../core/src/privacy/mask-evidence.mjs").deliveryMaskFacts;
import type { FingerprintKey, StoredFact } from "../../core/src/index.mjs";
import type { Scope } from "../../core/src/ports/index.d.ts";
import type { Connection } from "./driver.mjs";

export type MaskedTextSurface = "raw" | "card";
export type MaskedTextVerdict = "masked" | "clear" | "unavailable";
export type MaskedTextJudge = (texts: readonly string[]) => Promise<MaskedTextVerdict>;

export interface MaskedTextJudgmentOptions {
  fingerprintKeys?: (owner: string) => readonly FingerprintKey[] | Promise<readonly FingerprintKey[]>;
}

export interface MaskedTextJudgment {
  /** Prepare a read-scoped judgment using server-derived owners and a server-selected surface. */
  prepare(query: Connection["query"], owners: readonly string[], options: { surface: MaskedTextSurface }):
    Promise<{ judge: MaskedTextJudge }>;
}

/** Compare against masked spellings in the owners' personal text facts. */
export function createMaskedTextJudgment(options: MaskedTextJudgmentOptions): MaskedTextJudgment;

/** A core HMAC signer for a loaded key other than the owner's active key. */
export function retainedDigester(key: FingerprintKey): import("../../core/src/ports/privacy.d.ts").RetainedDigester;

/** A masked comparison over facts a reader already loaded; undefined when none is marked.
 * The first loaded key is the owner's active key. */
export function createMaskedFactCheck(scope: Scope, facts: readonly StoredFact[],
  loadKeys: () => readonly FingerprintKey[] | Promise<readonly FingerprintKey[]>, surface: MaskedTextSurface | "delivery"):
  MaskedTextJudge | undefined;

export function createRegroupReceiptCheck(scope: Scope, facts: readonly StoredFact[],
  keys: ReturnType<typeof import("./regroup-mask-cache.mjs").regroupMaskKeys>,
  cache: import("./regroup-mask-cache.mjs").RegroupMaskCache):
  ((texts: readonly string[], evidence: unknown) => Promise<MaskedTextVerdict>) | undefined;

export function createMaskedRawRead(scope: Scope, facts: readonly StoredFact[],
  cache?: import("./regroup-mask-cache.mjs").RegroupMaskCache):
  ((content: string, keys: readonly FingerprintKey[], address?: unknown) => Promise<MaskedTextVerdict>) | undefined;

export const MARKED_CARD_FACTS: string;

/** Probe the owner's marked personal text facts on the current connection. */
export function hasMarkedCardFacts(query: import("./memory-rows.mjs").Query, owner: string): Promise<boolean>;
