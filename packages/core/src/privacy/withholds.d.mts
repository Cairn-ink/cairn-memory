import type { Scope } from "../ports/common.d.ts";
import type { PassageFingerprint, RetainedDigester, RetainedShingles } from "../ports/privacy.d.ts";
import type { Tx } from "../ports/unit-of-work.d.ts";
import type { SuppressionFact, TextDigest, TextFact } from "../suppression-fact.mjs";
import type { FingerprintKey } from "./fingerprint.mjs";

/** Matches historical aliases by algorithm and value. Labelled MACs require the same domain. Invalid lists also withhold. */
export declare function exactDigestMatch(a: readonly TextDigest[], b: readonly TextDigest[]): boolean;
/** @internal */
export declare function snapshotReader(): {
  dataProperty(input: object, name: PropertyKey): PropertyDescriptor | undefined;
  field(input: object, name: PropertyKey): unknown;
  array<T>(input: unknown, copy: (value: unknown) => T, allowHoles?: boolean): readonly T[] | undefined;
};
/** @internal */
export interface FingerprintEvidence {
  digests?: readonly TextDigest[];
  keyId?: string | null;
  shingles?: readonly string[] | null;
  retainedShingles?: readonly RetainedShingles[];
}
/** @internal */
export declare function isValidFingerprint(
  passage: FingerprintEvidence | null | undefined,
): passage is FingerprintEvidence & { digests: readonly TextDigest[] };
/** @internal */
export declare function isValidThreshold(threshold: unknown): threshold is number;
/** @internal Compares validated digests for an exact hit or a comparable miss. */
export declare function compareValidatedDigests(a: readonly TextDigest[], b: readonly TextDigest[]): boolean | "ineligible";
/** @internal Checks same-key shingles after the fingerprints and threshold have been validated. */
export declare function shingleContainmentMatch(
  passage: FingerprintEvidence, reference: FingerprintEvidence, threshold: number, checkContainment: boolean,
  containmentKeyUnavailable?: boolean,
): boolean | "ineligible";
export declare function withholdsPassage(passage: PassageFingerprint, fact: TextFact, threshold?: number): boolean;
/** @internal True when core fingerprints alone cannot prove an exact miss against the fact. */
export declare function requiresLegacyMacDomain(fact: TextFact): boolean;
export declare function withholdsAnyPassage(
  passages: readonly PassageFingerprint[], facts: readonly TextFact[], threshold?: number,
): boolean;
/** @internal Distinguishes definite passage matches from ineligible evidence. */
export declare function passageWithholding(
  passages: readonly PassageFingerprint[], facts: readonly TextFact[], threshold?: number,
): boolean | "ineligible";
/** @internal Captures the fact side for repeated passage comparisons. */
export declare function preparePassageWithholding(
  facts: readonly TextFact[], threshold?: number,
): (passages: readonly PassageFingerprint[]) => boolean | "ineligible";
export declare function blocksMemoryPassage(
  passages: readonly PassageFingerprint[], facts: readonly TextFact[], key: { id: string } | null,
  threshold?: number, edit?: { id: string; createdAtMs: number },
): boolean;
/** @internal Trusts only facts validated by the adapter on the current save transaction. */
export declare function blocksSavePassages(
  tx: Tx, passages: readonly PassageFingerprint[], facts: readonly TextFact[], key: { id: string } | null,
  edit?: TextFact["sourceMemory"],
): boolean;
/** @internal */
export declare function attachSaveVisibility<T extends Tx>(tx: T): T;
/** @internal */
export declare function saveVisibilityContext(tx: Tx): { keyId: string | null, trustedFacts: WeakSet<SuppressionFact> } | undefined;
/** @internal */
export declare function withSaveVisibility<T>(
  key: { id: string } | null, body: (tx: Tx) => Promise<T>,
): (tx: Tx) => Promise<T>;
export declare function createTextWithholding(scope: Scope, facts: readonly TextFact[],
  loadKeys: () => Promise<{ fingerprintKey: FingerprintKey | null, digesters?: readonly RetainedDigester[] }>,
  allOrigins: boolean): Promise<(texts: readonly string[], legacyTexts?: readonly string[]) => Promise<boolean>>;
export declare function createUnkeyedTextWithholding(scope: Scope, facts: readonly TextFact[],
  hash: (text: string) => string): (texts: readonly string[]) => boolean;
