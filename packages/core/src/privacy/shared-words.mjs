const PAIRED = String.raw`\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}\u30FC`;
const RUN = new RegExp(String.raw`[${PAIRED}]+|(?![${PAIRED}])[\p{L}\p{N}](?:(?![${PAIRED}])[\p{L}\p{M}\p{N}])*|\p{S}+`, 'gu');
// NFKC writes some signs as letters or digits, which joins them to the word next to them: "①Bravo", "Bravo™", "CO₂".
// Two texts are compared twice: with those signs in the word, and with those signs apart from it.
export const SPELLINGS = [
  (/** @type {string} */ text) => text.normalize('NFKC').replace(/\uFE0F|\u20E3/g, ''),
  (/** @type {string} */ text) => text.replace(/[\p{No}\p{So}\uFE0F\u20E3]/gu, ' $& ').normalize('NFKC'),
];
const PAIRED_RUN = new RegExp(`^[${PAIRED}]`, 'u');
// These occur in almost every English message, so sharing one says nothing about where a memory came from.
const COMMON = new Set(('a an and are as at be because but by for from has have he her his i if in is it its me my of on or our she ' +
  'so that the their them then they this to user was we were when will with you your').split(' '));

/** Words, and pairs of characters in scripts that do not separate words. A capital A can name an option.
 * @param {string} spelled @param {(term: string) => boolean} [wanted] Keep only these. */
export function terms(spelled, wanted = () => true) {
  /** @type {Set<string>} */
  const words = new Set();
  /** @type {Set<string>} */
  const characters = new Set();
  for (const [run] of spelled.matchAll(RUN)) {
    if (!PAIRED_RUN.test(run)) {
      const word = run === 'A' ? run : run.toLowerCase();
      if (!COMMON.has(word) && wanted(word)) words.add(word);
      continue;
    }
    const list = [...run];
    for (const [index, character] of list.entries()) {
      if (wanted(character)) characters.add(character);
      const term = list.length === 1 ? character : character + list[index + 1];
      if ((list.length === 1 || index + 1 < list.length) && wanted(term)) words.add(term);
    }
  }
  return { words, characters, has: (/** @type {string} */ term) => words.has(term) || characters.has(term) };
}

/** @typedef {ReturnType<typeof terms>} Terms */

/** The terms two texts have in common. @param {Terms} one @param {Terms} other */
function shared(one, other) {
  return [...[...one.words].filter(other.has), ...[...other.words].filter(term => one.characters.has(term))];
}

/**
 * Whether a memory can do without the withheld texts: none of its words is only in those and not in its other sources,
 * and it has a word in common with something the person said there. A memory that was translated or reworded too much
 * to tell has no such word.
 * @param {string} memory
 * @param {readonly string[]} withheld The withheld messages that the memory cites, and what was forgotten.
 * @param {readonly { role: string, content: string }[]} sources The other messages it cites.
 */
export function standsWithout(memory, withheld, sources) {
  return SPELLINGS.every(spell => {
    const own = terms(spell(memory));
    // A message can be long. Only what the memory has as well matters.
    const inMemory = (/** @type {string} */ text) => terms(spell(text), own.has);
    const kept = sources.map(({ role, content }) => ({ role, terms: inMemory(content) }));
    return withheld.every(text => shared(own, inMemory(text)).every(term => kept.some(source => source.terms.has(term)))) &&
      kept.some(source => source.role === 'user' && shared(own, source.terms).length > 0);
  });
}
