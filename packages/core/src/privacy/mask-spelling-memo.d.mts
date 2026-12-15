declare const memoBrand: unique symbol;

/** Opaque spelling results from one masked comparison, bound to its work budget. */
export type MaskedSpellingMemo = Readonly<{ [memoBrand]: true }>;

export function rememberMaskSpellings(
  spellings: ReadonlyMap<string, { variants: string[] | null }>, limit: number | undefined,
): MaskedSpellingMemo;
export function lookupMaskSpellings(
  text: string, limit: number | undefined, memo?: MaskedSpellingMemo,
): string[] | null | undefined;

interface MaskResults {
  apply(input: string, rule: (input: string) => string, version: number, mode: string, scope: string): string;
}
export function maskResultsFor(read: object): MaskResults;
export class ReadSpellings extends Set<string> {
  constructor(v1: MaskResults, scopeKey: string);
  readonly v1: MaskResults;
  readonly scopeKey: string;
}
