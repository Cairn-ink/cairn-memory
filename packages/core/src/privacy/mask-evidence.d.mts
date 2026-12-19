import type { Scope } from "../ports/common.d.ts";
import type { MaskComparisonEvidence, StoredFact, TextFact } from "../suppression-fact.mjs";
import type { FingerprintKey } from "./fingerprint.mjs";
declare const anchorPlanBrand: unique symbol;
/** Opaque, immutable and local to the module instance that prepared the read. */
export interface MaskedAnchorPlan {
  readonly [anchorPlanBrand]: true;
}
/** Adapters can carry the outer store identity along with the text fact. */
export type MaskedReadFact = TextFact & Partial<Pick<StoredFact, "factId" | "incarnation">>;
export declare const interiorMaskGrams: ReadonlySet<string>;
export declare function deliveryMaskFacts(stored: Iterable<StoredFact>, owner: Scope["owner"]):
  Map<Scope["namespace"], StoredFact[]> | undefined;
export declare function hasMaskEvidence(fact: TextFact): boolean;
export declare function maskComparisonEvidence(text: string, preimages: Iterable<string>, unknownDigest: boolean): MaskComparisonEvidence;
export declare function maskedAnchorFloor(denominator: number, bracketGrams: number, exactAnchors: number): number;
export declare function rawAnchorGrams(raw: string): Set<string> | null;
/** @internal */
export declare function anchorPlanBinding(scope: Scope, facts: readonly MaskedReadFact[]): string | undefined;
/** @internal */
export declare function rememberAnchorPlan(binding: string, key: FingerprintKey,
  inputs: ReadonlySet<string>, skips: ReadonlySet<number>): MaskedAnchorPlan;
/** @internal */
export declare function matchingAnchorSkips(plan: MaskedAnchorPlan | undefined, scope: Scope, facts: readonly MaskedReadFact[],
  key: FingerprintKey | null | undefined): {
    covers(texts: readonly string[]): boolean;
    skips(index: number): boolean;
  } | undefined;
export declare function withProjectedDigests(fact: TextFact, digests: TextFact["text"]["digests"]): TextFact;
