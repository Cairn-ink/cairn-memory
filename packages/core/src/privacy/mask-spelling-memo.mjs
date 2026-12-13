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

/** @typedef {(input: string) => string} Mask */

/** A read token has no enumerable state. Keep raw inputs private even on inspection.
 * @type {WeakMap<object, MaskResults>} */
const results = new WeakMap();

/** @param {object} read */
export function maskResultsFor(read) {
  let memo = results.get(read);
  if (!memo) results.set(read, memo = new MaskResults());
  return memo;
}

class MaskResults {
  /** @type {Map<string, { rule: Mask, version: number, mode: string, scope: string, value: string }[]>} */
  #byInput = new Map();
  #size = 0;

  /** @param {string} input @param {Mask} rule @param {number} version
   * @param {string} mode @param {string} scope */
  apply(input, rule, version, mode, scope) {
    const entries = this.#byInput.get(input);
    const prior = entries?.find(entry => entry.rule === rule && entry.version === version &&
      entry.mode === mode && entry.scope === scope);
    if (prior) return prior.value;
    const value = rule(input);
    if (this.#size < 128 && input.length <= 4096) {
      const entry = { rule, version, mode, scope, value };
      if (entries) entries.push(entry);
      else this.#byInput.set(input, [entry]);
      this.#size++;
    }
    return value;
  }
}

/** Whole spellings belong to this comparison only.
 * @extends {Set<string>}
 */
export class ReadSpellings extends Set {
  /** @param {MaskResults} v1 @param {string} scopeKey */
  constructor(v1, scopeKey) {
    super();
    this.v1 = v1;
    this.scopeKey = scopeKey;
  }
}
