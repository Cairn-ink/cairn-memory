import { CoreError } from "../errors.mjs";
import {
  applyMasks, memorySecretMasks, mergeMasks, redactCore, redactHostedCurrent, redactV1, urlCredentialMasks,
} from "./redact.mjs";

/** @param {unknown} value @param {number} [rawMax] */
export function normalizeBoundedText(value, rawMax = 20_000) {
  if (typeof value !== "string" || value.length > rawMax) throw new CoreError("invalid_text");
  const clean = redactV1(value.normalize("NFKC")).replace(/\s+/gu, " ").trim();
  if (!clean || clean === "[REDACTED]" || clean.includes("\0")) throw new CoreError("invalid_text");
  return clean;
}

/** @param {unknown} value @param {number} max @param {boolean} [truncate] @param {number} [rawMax] */
export function boundedText(value, max, truncate = false, rawMax = 20_000) {
  const clean = normalizeBoundedText(value, rawMax);
  if (!truncate && clean.length > max) throw new CoreError("invalid_text");
  let result = "";
  for (const point of clean) {
    if (result.length + point.length > max) break;
    result += point;
  }
  return result;
}

/** @param {string} text */
export function cleanContent(text) {
  return text.replace(/[\uD800-\uDFFF]/gu, "\uFFFD").replaceAll("\0", "");
}

/** Historical capture pipeline. Preserve the stored whitespace.
 * @param {string} text
 */
export function prepareHostedCaptureText(text) {
  return redactHostedCurrent(cleanContent(text).normalize("NFKC"));
}

/** @param {string} text */
export function normalizeForHash(text) {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/** New-content pipeline. NFKC exposes fullwidth credential syntax before masking.
 * @param {unknown} raw
 */
export function prepareCoreText(raw) {
  if (typeof raw !== "string") throw new CoreError("invalid_input");
  return redactCore(cleanContent(raw).normalize("NFKC")).replace(/\s+/gu, " ").trim();
}

/** Normalize a source excerpt before admission. Legacy core/validation.mjs:37–58.
 * @param {string} text
 */
export function receiptExcerpt(text) {
  const normalized = redactCore(text.normalize("NFKC")).replace(/\s+/gu, " ");
  const clean = normalized.trim();
  // Legacy boundedText appends whole code points after trimming (core/validation.mjs:37–58).
  // A saved excerpt can end at 800 units, or 799 before a supplementary code point.
  if ((text.length === 799 || text.length === 800) && text === clean + " ") return text;
  if (clean.length <= 800) return clean;
  const last = clean.charCodeAt(799);
  const next = clean.charCodeAt(800);
  return clean.slice(0, last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 799 : 800);
}

const DIGIT = String.raw`\p{Nd}`;
const DASH = String.raw`\p{Pd}\u2212\u05be`;
const DOT = "[.．]";
const COLON = "[:：]";
const SIGN = `[+＋${DASH}]`;
const OPEN = "[(（]";
const CLOSE = "[)）]";
const SPACE = String.raw`\s+`;
const TIGHT = `[./．／${DASH}]`;
const EXTENSION = String.raw`\s*(?:x|ext[.．]?|分機)\s*\p{Nd}+`;
const TIME = `${DIGIT}{2}${COLON}${DIGIT}{2}(?:${COLON}${DIGIT}{2})?(?:${DOT}${DIGIT}+)?`;
const DATE = String.raw`${DIGIT}{4}(?<sep>[-./－．／])${DIGIT}{2}\k<sep>${DIGIT}{2}(?:(?:T|${SPACE})${TIME}(?:Z|${SIGN}${DIGIT}{2}${COLON}?${DIGIT}{2})?)?`;
const AMOUNT = `[${DASH}]?(?:${DIGIT}{1,3}(?:[,，]${DIGIT}{3})+(?:${DOT}${DIGIT}+)?|${DIGIT}*${DOT}${DIGIT}+)`;
const VERSION = `(?:[vｖ]?${DIGIT}{1,3}(?:${DOT}${DIGIT}{1,3}){2,3}|${DIGIT}{1,2}${DOT}${DIGIT}{1,2}${DOT}${DIGIT}{4,}|[vｖ]${DIGIT}+(?:${DOT}${DIGIT}+)+)`;
const SEMVER = String.raw`[vV]?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-z]+(?:\.[\da-z]+)*(?:\+[\da-z]+(?:\.[\da-z]+)*)?|\+[\da-z]+(?:\.[\da-z]+)*)`;
const HEX = String.raw`(?:0x[\da-f]+|(?=[\da-f]*[a-f])[\da-f]+|[\da-f]{40}|[\da-f]{64})`;
const UUID = String.raw`[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}`;
const DIGEST = String.raw`sha256:[\da-f]{64}`;
const IMAGE = String.raw`data:image\/[a-z0-9.+-]+(?:;[a-z0-9=.-]+)*;base64,[a-z0-9+/]+=*`;
const CSS_COLOR = String.raw`#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})`;
const LINE_COLUMN = String.raw`\p{Nd}+:\p{Nd}{1,6}(?!${TIGHT}${DIGIT})`;
const LITERAL = `(?:${IMAGE}|${DIGEST}|${UUID}|${CSS_COLOR}|${DATE}|${TIME}|${LINE_COLUMN}|${SEMVER}|${VERSION}|${AMOUNT}|${HEX})`;
const LITERAL_END = String.raw`(?![a-z_\p{Nd}]|${TIGHT}${DIGIT}|[+＋]${DIGIT}|${COLON}${DIGIT}|[,，]${DIGIT}|\s*(?:x|ext[.．]?|分機)\s*${DIGIT})`;

// The digit groups inside a tight run are indivisible. A whitespace
// boundary can start a separate literal unless the phone is explicitly marked.
const GROUP = `(?:[+＋]\\s*)?${OPEN}?${DIGIT}+`;
const CONNECTOR = `(?:${CLOSE}(?:${TIGHT}|\\s)*|(?:${TIGHT}|\\s)+)`;
const PHONE = `${GROUP}(?:(?:${CONNECTOR}${GROUP}|${OPEN}${DIGIT}+))*`;
const MARKED = `(?:[+＋]\\s*${OPEN}?|${OPEN}?[0０]?\\p{Nd}*(?:\\s+${OPEN})[0０]${CLOSE})`;
const START = String.raw`(?<![a-z_\p{Nd}])(?<!${DIGIT}${TIGHT})`;
const TOKEN = new RegExp(`(?<literal>${START}${LITERAL}${LITERAL_END})|(?<phone>${PHONE})`, "giu");
const MARKED_PHONE = new RegExp(`^${MARKED}`, "iu");
const WHOLE_LITERAL = new RegExp(`${START}${LITERAL}${LITERAL_END}`, "iyu");
const AFTER_PHONE = new RegExp(`${CLOSE}?(?:${EXTENSION})`, "iyu");
const WHITESPACE = /\s+/gu;

/** @typedef {{start: number, end: number}} ContactSpan */

const EMAIL_ATOM = /[\p{L}\p{M}\p{N}.．!#$%&'*+/=?^_`{|}~-]/u.source;
const EMAIL_DOMAIN = /[\p{L}\p{M}\p{N}-]+(?:[.．][\p{L}\p{M}\p{N}-]+)*|\[(?:\d{1,3}(?:\.\d{1,3}){3}|IPv6:[0-9a-f:.]+)\]/u.source;
const ADDRESS_DOMAIN = `[@＠](?:${EMAIL_DOMAIN})`;
const UNQUOTED_EMAIL = `${EMAIL_ATOM}+${ADDRESS_DOMAIN}`;
const QUOTE = /(?<!\\)\\*"/u.source;
const EMAIL_OR_QUOTE = new RegExp(`((?<!${EMAIL_ATOM})${UNQUOTED_EMAIL})|${QUOTE}`, "giu");
const QUOTED_DOMAIN = new RegExp(ADDRESS_DOMAIN, "iyu");
const ADJACENT_EMAIL = new RegExp(UNQUOTED_EMAIL, "iyu");
/** @param {string} text @returns {Iterable<ContactSpan>} */
function emails(text) {
  const tokens = new RegExp(EMAIL_OR_QUOTE);
  const domain = new RegExp(QUOTED_DOMAIN);
  const adjacent = new RegExp(ADJACENT_EMAIL);
  /** @type {number[]} */
  const quotes = [];
  /** @type {ContactSpan[]} */
  const spans = [];
  /** @param {number} start @param {number} end */
  function unquoted(start, end) {
    const first = text[start];
    const wrapped = (first === "'" || first === "`") && text[end] === first;
    spans.push({ start: start + Number(wrapped), end });
  }
  for (let match; (match = tokens.exec(text));) {
    const [token, email] = match;
    let end = tokens.lastIndex;
    if (email) {
      unquoted(match.index, end);
    } else {
      // A quote preceded by an odd number of backslashes is escaped.
      if (token.length % 2 === 0) continue;
      const start = quotes.at(-1);
      domain.lastIndex = end;
      if (start === undefined || !domain.test(text)) {
        quotes.push(end - 1);
        continue;
      }
      // A quoted address covers the addresses it contains. Removing its two
      // quote tokens here also prevents exposing an address on the next pass.
      quotes.pop();
      while (spans.length && spans[spans.length - 1].start >= start) spans.pop();
      end = domain.lastIndex;
      spans.push({ start, end });
    }
    // A domain that just matched is a boundary even when the next address
    // is attached by a character such as / that can start its local part.
    adjacent.lastIndex = end;
    while (adjacent.test(text)) {
      unquoted(end, adjacent.lastIndex);
      end = adjacent.lastIndex;
    }
    tokens.lastIndex = end;
  }
  return spans;
}

/** @param {string} digit */
function isDecimalZero(digit) {
  // Unicode decimal digits occupy consecutive groups of ten.
  const point = digit.codePointAt(0) ?? 0;
  let start = point;
  while (start > 0 && /\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
  return (point - start) % 10 === 0;
}

/** @param {string} text @param {number} from @param {number} to */
function* phones(text, from, to) {
  const chunk = text.slice(from, to);
  const tokens = new RegExp(TOKEN);
  const literal = new RegExp(WHOLE_LITERAL);
  const extension = new RegExp(AFTER_PHONE);
  /** @type {ContactSpan | undefined} */
  let previous;
  for (let match; (match = tokens.exec(chunk));) {
    const { index: start, 0: token, groups } = match;
    if (groups?.literal) continue;
    let end = tokens.lastIndex;
    const plus = token.search(/[+＋]/u);
    if (!MARKED_PHONE.test(token)) {
      for (const space of token.matchAll(WHITESPACE)) {
        if (plus >= 0 && plus < space.index) break;
        if ("+＋".includes(token[space.index - 1])) continue;
        literal.lastIndex = start + space.index + space[0].length;
        if (!literal.test(chunk)) continue;
        end = start + space.index;
        break;
      }
    }
    const run = chunk.slice(start, end);
    const digits = run.replace(/[^\p{Nd}]/gu, "");
    const bareShort = run === digits && /^\p{Nd}{7}$/u.test(digits) && !isDecimalZero(String.fromCodePoint(digits.codePointAt(0) ?? 0));
    tokens.lastIndex = end;
    if (!/^\p{Nd}{7}/u.test(digits) || bareShort) continue;
    extension.lastIndex = end;
    const extended = extension.test(chunk);
    const wrapped = /^[(（][\p{Nd}]+$/u.test(run);
    if (extended) end = extension.lastIndex;
    else if (!wrapped && /[)）]/u.test(chunk[end] ?? "") &&
        (run.match(/[(（]/gu)?.length ?? 0) > (run.match(/[)）]/gu)?.length ?? 0)) end++;
    tokens.lastIndex = end;
    const span = { start: from + start + Number(wrapped && !extended), end: from + end };
    if (previous && /^\s+$/u.test(text.slice(previous.end, span.start))) previous.end = span.end;
    else {
      if (previous) yield previous;
      previous = span;
    }
  }
  if (previous) yield previous;
}

/** @param {string} text @returns {Iterable<ContactSpan>} */
function* contactSpans(text) {
  let offset = 0;
  for (const span of emails(text)) {
    yield* phones(text, offset, span.start);
    yield span;
    offset = span.end;
  }
  yield* phones(text, offset, text.length);
}

/** Mask contact details and secrets in memory text using only its spelling.
 * @param {string} text
 */
export function maskMemoryText(text) {
  for (;;) {
    const masks = memorySecretMasks(text);
    const credentials = urlCredentialMasks(text);
    for (const { start, end } of contactSpans(text)) {
      // The password and host together would otherwise look like an email.
      if (!credentials.some(([from, to]) => from <= start && start < to)) masks.push([start, end]);
    }
    const next = applyMasks(text, mergeMasks([...masks, ...credentials]));
    if (next === text) return text;
    text = next;
  }
}

/** Normalize a new memory while keeping the historical fingerprint pipelines independent.
 * @param {string} raw
 */
export function prepareMemoryText(raw) {
  return normalizeMemoryText(cleanContent(raw));
}

/** @param {string} raw */
export function normalizeMemoryText(raw) {
  const masked = maskMemoryText(raw.normalize("NFKC"));
  return maskMemoryText(masked.replace(/\s+/gu, " ").trim());
}
