declare const memoBrand: unique symbol;

/** Opaque spelling results from one masked comparison, bound to its work budget. */
export type MaskedSpellingMemo = Readonly<{ [memoBrand]: true }>;

export function rememberMaskSpellings(
  spellings: ReadonlyMap<string, { variants: string[] | null }>, limit: number | undefined,
): MaskedSpellingMemo;
export function memoizedMaskSpellings(
  text: string, limit: number | undefined, memo?: MaskedSpellingMemo,
): string[] | null;
