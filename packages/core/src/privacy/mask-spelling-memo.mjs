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
export function lookupMaskSpellings(text, limit, memo) {
  const saved = memo && memos.get(memo);
  const match = saved?.limit === limit ? saved?.spellings.get(text) : undefined;
  return match?.variants;
}

/** Each comparison collects its own whole spellings. Only the V1 results
 * are shared by comparisons on the same scoped SQLite reader.
 * @extends {Set<string>}
 */
export class ReadSpellings extends Set {
  /** @param {Map<string, string>} v1 */
  constructor(v1) {
    super();
    this.v1 = v1;
  }
}
