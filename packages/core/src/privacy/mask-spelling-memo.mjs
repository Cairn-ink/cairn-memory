import { maskedComparisonTexts } from "./text.mjs";

/** @typedef {import("./mask-spelling-memo.mjs").MaskedSpellingMemo} MaskedSpellingMemo */

/** @type {WeakMap<MaskedSpellingMemo, {
 *   limit: number | undefined,
 *   spellings: ReadonlyMap<string, { variants: string[] | null }>,
 * }>} */
const memos = new WeakMap();

/** @param {ReadonlyMap<string, { variants: string[] | null }>} spellings @param {number | undefined} limit */
export function rememberMaskSpellings(spellings, limit) {
  const memo = /** @type {MaskedSpellingMemo} */ (Object.freeze({}));
  memos.set(memo, { spellings, limit });
  return memo;
}

/** @param {string} text @param {number | undefined} limit @param {MaskedSpellingMemo | undefined} memo */
export function memoizedMaskSpellings(text, limit, memo) {
  const saved = memo && memos.get(memo);
  const match = saved?.limit === limit ? saved?.spellings.get(text) : undefined;
  // Null is the work-limit outcome. Only a missing result runs a new scan.
  return match ? match.variants : maskedComparisonTexts(text, undefined, limit);
}
