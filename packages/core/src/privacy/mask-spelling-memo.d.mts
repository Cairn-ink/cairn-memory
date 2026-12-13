declare const memoBrand: unique symbol;

/** Opaque spelling results from one masked comparison, bound to its work budget. */
export type MaskedSpellingMemo = Readonly<{ [memoBrand]: true }>;

export function rememberMaskSpellings(
  spellings: ReadonlyMap<string, { variants: string[] | null }>, limit: number | undefined,
): MaskedSpellingMemo;
export function lookupMaskSpellings(
  text: string, limit: number | undefined, memo?: MaskedSpellingMemo,
): string[] | null | undefined;

export class ReadSpellings extends Set<string> {
  constructor(v1: Map<string, string>);
  readonly v1: Map<string, string>;
}
