import type { MaskedSpellingMemo } from "./mask-spelling-memo.mjs";
import type { Scope } from "../ports/common.d.ts";
import type { RetainedDigester } from "../ports/privacy.d.ts";
import type { TextFact } from "../suppression-fact.mjs";
import type { FingerprintKey } from "./fingerprint.mjs";
import type { MaskedAnchorPlan, MaskedReadFact } from "./mask-evidence.mjs";

/** Incoming texts above this many sentences are withheld for owners with a legacy passage fact. */
export declare const MAX_LEGACY_PASSAGE_SENTENCES: number;
/** Sentence and line slices with UTF-16 offsets into the matcher's normalized spelling. */
export declare function sentencesOf(spelling: string, contextual?: boolean):
  { text: string; spaceBefore: boolean; start: number; end: number }[] | null;
/** A full-mode text fact with no shingles whose digests include a keyless hosted-v1 SHA. */
export declare function hasLegacyPassageDigest(fact: TextFact): boolean;
/** Returns a matcher for the scope's legacy passage facts, or undefined when none apply. */
export declare function legacyPassageMatcher(scope: Scope, facts: readonly TextFact[],
  options?: { failClosed?: boolean }): ((raw: string) => boolean) | undefined;
/** Returns the bounded sentence and line matcher for Raw forget facts. */
export declare function forgetPassageMatcher(scope: Scope, facts: readonly TextFact[],
  options?: { failClosed?: boolean; onLimit?: () => never; forgetText?: string }): ((raw: string) => boolean) | undefined;
export declare const MAX_BOUNDARY_SIGNATURES: number;
export declare function keyedExactText(raw: string, key: FingerprintKey): Promise<TextFact["text"]>;
export declare function keyedForgetPassages(scope: Scope, facts: readonly TextFact[], hostedPrefix: string,
  retained?: readonly RetainedDigester[], onLimit?: () => never):
  ((raw: string, keys: readonly FingerprintKey[], failClosed?: boolean,
    verified?: { signer: CryptoKey; macs: ReadonlyMap<string, string> }) => Promise<boolean | "unavailable">) | undefined;
export interface MaskedPassageOptions {
  /** Include marked edit facts as well as forget facts. Defaults to forget only. */
  allOrigins?: boolean;
  /** Supply the same key used by the masked text reader. Omission or null enables the keyless work cap. */
  fingerprintKey?: FingerprintKey | null;
  /** Applied only when every requested string belongs to the plan's input set. */
  plan?: MaskedAnchorPlan;
}
type MaskedShaRead = (texts: string | readonly string[], memo?: MaskedSpellingMemo) => import("./withholds.mjs").MaskedReadOutcome;
export declare function prepareMaskedShaRead(scope: Scope, facts: readonly MaskedReadFact[],
  options?: MaskedPassageOptions): MaskedShaRead;
/** Read-time SHA comparison of additional masked spellings for marked forget facts by default. */
export declare function readTimeMaskedPassageWithholding(scope: Scope, facts: readonly MaskedReadFact[],
  options?: MaskedPassageOptions): {
    (texts: string | readonly string[]): boolean;
    detailed: MaskedShaRead;
  };
export declare function readTimePassageWithholding(scope: Scope, facts: readonly MaskedReadFact[],
  options?: Omit<MaskedPassageOptions, "allOrigins"> & { failClosed?: boolean }): ((raw: string) => boolean) | undefined;
