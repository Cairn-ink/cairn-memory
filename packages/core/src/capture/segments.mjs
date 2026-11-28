import { CoreError } from "../errors.mjs";

export const SEGMENTER_VERSION = 1;

const breaks = [
  { pattern: /^(?: {0,3}#{1,6}(?=[ \t\r\n]|$)| {0,3}\S[^\r\n]*\r?\n {0,3}(?:=+|-+)[ \t]*(?=\r?$))/gmu, before: true },
  { pattern: /(?:\r\n|\r(?!\n)|\n)(?:[ \t]*(?:\r\n|\r(?!\n)|\n))+/gu },
  { pattern: /\r\n|[\r\n]/gu },
  { pattern: /[。！？!?]|\.(?=[ \r\n]|$)/gu },
];

/**
 * @param {string} content
 * @param {{maxTokens: number, countTokens(text: string): number}} options
 * @returns {{start: number, end: number}[]}
 */
export function segmentText(content, { maxTokens, countTokens }) {
  const offsets = [0];
  for (const point of content) offsets.push(offsets[offsets.length - 1] + point.length);
  const last = offsets.length - 1;
  const ranges = [];
  for (let first = 0; first < last;) {
    const start = offsets[first];
    /** @param {number} end */
    const fits = end => countTokens(content.slice(start, end)) <= maxTokens;
    if (fits(content.length)) {
      ranges.push({ start, end: content.length });
      break;
    }

    let low = first;
    let high = last;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (fits(offsets[middle])) low = middle;
      else high = middle;
    }
    if (low === first) throw new CoreError("context_budget_exceeded");

    let end = offsets[low];
    const prefix = content.slice(start, end);
    for (const { pattern, before } of breaks) {
      const matches = Array.from(prefix.matchAll(pattern)).reverse();
      const preferred = matches.map(match => start + match.index + (before ? 0 : match[0].length))
        .find(cut => cut > start && (cut === end || fits(cut)));
      if (preferred !== undefined) {
        end = preferred;
        break;
      }
    }
    ranges.push({ start, end });
    while (offsets[low] > end) low--;
    first = low;
  }
  return ranges;
}
