import { CoreError } from "../errors.mjs";
import { ReadSpellings } from "./mask-spelling-memo.mjs";
import { sentencesOf } from "./legacy-passages.mjs";
import {
  applyMasks, mayHaveMemorySecretV1, MEMORY_SECRET_TRIGGERS_V1, memorySecretMasks, mergeMasks, redactCore, redactHostedCurrent, redactV1,
  urlCredentialMasks,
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
  if (clean.length <= max) return clean;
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

/** The text as it was written, to keep beside its stored converted form. Undefined when both are the same text,
 * when more than the conversion changed it, or when either form holds a secret.
 * @param {string} raw @param {string} content The stored text.
 */
export function originalTextOf(raw, content) {
  const own = cleanContent(raw);
  return own !== content && own.normalize("NFKC") === content && redactCore(content) === content && redactCore(own) === own
    ? own : undefined;
}

/** Captured text. Comparisons, search, fingerprints and models use only `content`.
 * @param {string} raw @returns {{ content: string, original?: string }}
 */
export function prepareCaptureText(raw) {
  const content = redactCore(cleanContent(raw).normalize("NFKC"));
  const original = originalTextOf(raw, content);
  return original === undefined ? { content } : { content, original };
}

/** The text as it was written, for a store that keeps it beside `content`: null unless it is another spelling of `content`.
 * @param {string} content @param {unknown} original */
export function keptOriginal(content, original) {
  return typeof original === "string" && original !== content && original.normalize("NFKC") === content ? original : null;
}

/** The text to show a person: as it was written, while the stored text is still its converted form.
 * @param {string} content @param {unknown} original
 * @param {(text: string) => string} [mask] A masking rule that the caller applies to everything it shows.
 */
export function displayText(content, original, mask = text => text) {
  const shown = mask(content);
  const kept = shown === content ? keptOriginal(content, original) : null;
  return kept === null ? shown : mask(kept);
}

/** @param {string} text */
export function normalizeForHash(text) {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/** @param {string} text Normalized, so that full-width marks count too. */
export const withoutLastMark = text => text.replace(/[\s.。!?]+$/u, "");

/** A sentence with each other last mark, and without one: for the people who read it, that is the same sentence.
 * Only a forgotten text may match these. Somebody who corrects a memory can change its last mark.
 * @param {string} text */
export function lastMarkSpellings(text) {
  if (text.length > MASKED_MEMORY_MAX_UNITS) return [];
  const plain = text.normalize("NFKC"), stem = withoutLastMark(plain);
  return stem === "" ? [] : ["", ".", "。", "!", "?"].map(mark => stem + mark).filter(spelling => spelling !== plain);
}

/** What a saved document is as a whole: its text with and without the title, and as a memory of the same text would be stored.
 * A title is a first line without a full stop, and an empty line follows it.
 * @param {string} text */
export function wholeDocumentTexts(text) {
  const texts = [text, text.replace(/^[^\r\n]*[^\r\n.。]\r?\n\r?\n(?=[^]*\S)/u, "")];
  const masked = texts.map(cleanContent).flatMap(cleaned => {
    const unmasked = unmaskedMemoryText(cleaned);
    // No memory has a longer text with something to mask.
    return unmasked.length > MASKED_MEMORY_MAX_UNITS ? [] :
      MEMORY_MASK_RULES.map(({ mask }) => memoryMaskPasses(cleaned, mask).second).filter(spelling => spelling !== unmasked);
  });
  return [...new Set([...texts, ...masked])];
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
const TIME_TAIL = `${COLON}${DIGIT}{2}(?:${COLON}${DIGIT}{2})?(?:${DOT}${DIGIT}+)?`;
const TIME = `${DIGIT}{2}${TIME_TAIL}`;
const DATE = String.raw`${DIGIT}{4}(?<sep>[-./－．／])${DIGIT}{2}\k<sep>${DIGIT}{2}(?:(?:T|${SPACE})${TIME}(?:Z|${SIGN}${DIGIT}{2}${COLON}?${DIGIT}{2})?)?`;
const YEAR = "(?:[1１][9９]|[2２][0０])[0-9０-９]{2}";
const MONTH = "(?:[1１][0-2０-２]|[0０]?[1-9１-９])";
const DAY = "(?:[12１２][0-9０-９]|[3３][01０１]|[0０]?[1-9１-９])";
const ROC_YEAR = "(?:[1１][0-9０-９]{2}|[0０]?[1-9１-９][0-9０-９]|[0０]{0,2}[1-9１-９])";
const SLASH = "[/／]";
const DATE_SEPARATORS = [SLASH, DOT, `[${DASH}]`];
const RANGE = `\\s*(?:[${DASH}~～〜至到]|to)\\s*`;
const MONTH_DAY = `${MONTH}${SLASH}${DAY}`;
const FULL_DATE = `(?:${DATE_SEPARATORS.map(separator =>
  `${YEAR}${separator}${MONTH}${separator}${DAY}|(?:${MONTH}${separator}${DAY}|${DAY}${separator}${MONTH})${separator}${YEAR}`
).join("|")}|${ROC_YEAR}${SLASH}${MONTH_DAY})`;
const YEAR_MONTH = `${YEAR}(?:${SLASH}|${DOT}|[${DASH}])${MONTH}`;
const MONTH_YEAR = `${MONTH}${SLASH}${YEAR}`;
const SHORT_DATE_RANGE = DATE_SEPARATORS.map(separator =>
  `${separator === SLASH ? `(?:${YEAR}|${ROC_YEAR})` : YEAR}${separator}${MONTH}${separator}${DAY}${RANGE}${MONTH}${separator}${DAY}`
).join("|");
const CLOCK = `${DIGIT}{1,2}${TIME_TAIL}`;
const DATE_TIME = `(?:(?:T|${SPACE})${CLOCK}(?:${RANGE}${CLOCK}|Z|${SIGN}${DIGIT}{2}${COLON}?${DIGIT}{2})?)?`;
const CALENDAR_END = String.raw`(?![a-z_\p{Nd}]|${TIGHT}${DIGIT}|[+＋]${DIGIT}|${COLON}${DIGIT})`;
const DATE_PHONE = String.raw`(?=[0０+＋])(?:[+＋]\s*${OPEN}?)?${DIGIT}(?:(?:${TIGHT}|\s|${CLOSE})*${DIGIT}){8}`;
const MONTH_DAY_BEFORE_DATE_OR_PHONE = `${MONTH_DAY}${CALENDAR_END}(?=${SPACE}(?:(?:${FULL_DATE}|${MONTH_DAY})${CALENDAR_END}|${DATE_PHONE}))`;
const PHONE_IN_PAIRS = String.raw`${DIGIT}{2}(?:[ \t]+${DIGIT}{2}(?=\s|$)){2}`;
const CALENDAR = String.raw`(?:${FULL_DATE}${RANGE}(?:${FULL_DATE}|(?!${PHONE_IN_PAIRS})${DAY})|${MONTH_DAY}${RANGE}${MONTH_DAY}(?:${SLASH}${YEAR})?|${YEAR_MONTH}${RANGE}${YEAR_MONTH}|${MONTH_YEAR}${RANGE}${MONTH_YEAR}|${FULL_DATE}|${MONTH_DAY_BEFORE_DATE_OR_PHONE})${DATE_TIME}`;
const YEAR_RANGE = String.raw`(?<years>(?:FY)?(?<firstYear>${YEAR})(?:${RANGE}|\s*${SLASH}\s*)(?<lastYear>${YEAR}))`;
const PHONE_WORD = String.raw`(?:(?<![a-z0-9])(?:phones?|tel|telephone|mobile|cell(?:phone)?|call|fax|whatsapp|contact|dial|my\s+number)(?![a-z])|電話|手機|市話|傳真|分機|來電|撥打|聯絡|連絡|我的號碼)`;
const PHONE_CONNECTOR = String.raw`(?:號(?:碼)?|方式|[是為]|(?<![a-z0-9])(?:number|no|is|me|him|her|us|them|at|on)(?![a-z0-9])|[\s.．:：=＝#＃()（）"'「」_-])`;
const PHONE_CUE = new RegExp(`(?<=${PHONE_WORD}${PHONE_CONNECTOR}*)`, "iyu");
const PHONE_WORD_IN_CLAUSE = new RegExp(PHONE_WORD, "giu");
const CLAUSE_END = /[\r\n\u2028\u2029。!?;！？；]|(?<!\b(?:tel|ext|no))[.．](?=\s)/giu;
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
const IP_OCTET = String.raw`(?:25[0-5]|2[0-4]\d|[01]?\d?\d)`;
const IP_NETWORK = String.raw`${IP_OCTET}(?:${DOT}${IP_OCTET}){3}(?:[/／](?:3[0-2]|[12]?\d)|[-－]\d+)?`;
const DECIMAL_FRACTION = String.raw`(?!(?:${DIGIT}{3,4})(?!${DIGIT}))${DIGIT}+`;
const DECIMAL = `${DIGIT}*${DOT}${DECIMAL_FRACTION}`;
const CONTACT_LITERAL = `(?<contactLiteral>${IP_NETWORK}|${OPEN}?${DECIMAL}${CLOSE}?)`;
const LITERAL_TOKEN = `${START}(?:(?:${SHORT_DATE_RANGE})${DATE_TIME}${CALENDAR_END}(?!${EXTENSION})|${CONTACT_LITERAL}${LITERAL_END}|${LITERAL}${LITERAL_END}|${CALENDAR}${CALENDAR_END}(?!${EXTENSION})|${YEAR_RANGE}${CALENDAR_END})`;
const TOKEN = new RegExp(`(?<literal>${LITERAL_TOKEN})|${PHONE}`, "giu");
const MARKED_PHONE = new RegExp(`^${MARKED}`, "iu");
const PARENTHESIZED_AREA_CODE = new RegExp(`^${OPEN}${DIGIT}{1,4}${CLOSE}\\s*${DIGIT}`, "u");
const GLUED_PHONE_END = /[-－]?\p{Script=Latin}/uy;
const RANGE_NUMBER = String.raw`[0-9０-９]+(?:${DOT}[0-9０-９]+)?`;
const RANGE_CONNECTORS = "[-－–—−~～至到]|to";
const NUMBER_RANGE = new RegExp(String.raw`^${OPEN}?(${RANGE_NUMBER})\s*(${RANGE_CONNECTORS})\s*(${RANGE_NUMBER})${CLOSE}?$`, "iu");
const RANGE_PREFIX = String.raw`(?:[+＋]\s*|${OPEN}${DIGIT}{1,4}${CLOSE}\s*)?${OPEN}?`;
const SEPARATED_CONNECTOR = String.raw`\s*(?:${RANGE_CONNECTORS})\s*`;
const RANGE_CONNECTOR_AFTER = new RegExp(SEPARATED_CONNECTOR, "iyu");
const SEPARATED_RANGE = new RegExp(String.raw`${RANGE_PREFIX}(${RANGE_NUMBER})\s*(${RANGE_CONNECTORS})\s*(${RANGE_NUMBER})${CLOSE}?${LITERAL_END}`, "iyu");
const FRACTION = new RegExp(`^${DIGIT}{1,5}[/／]${DIGIT}{1,5}$`, "u");
const WRAPPED_AMOUNT = new RegExp(`${OPEN}[0０]${DOT}${DIGIT}{3,4}${CLOSE}${LITERAL_END}`, "iyu");
const COUNTING_GROUPS = /^[0-9０-９]{1,2}(?: +[0-9０-９]{1,2}){3,}$/u;
const WHOLE_LITERAL = new RegExp(LITERAL_TOKEN, "iyu");
const AFTER_PHONE = new RegExp(`${CLOSE}?(?:${EXTENSION})`, "iyu");
// Version 1 takes the opening bracket before a whole date for the start of a phone, or for a part of one.
// Eight digits without separators are no date here, because a phone can look the same.
// Only the first date and its time may stand before a phone. In every longer form the last digits could be the first ones of
// the phone, as in "2026-12-24 - 23 456 789", so no other digits may follow.
const LAST_DIGITS = `(?!(?:\\s|${TIGHT}|[~～〜至到+＋]|to)*${OPEN}?${DIGIT})`;
const DATE_END = `${CALENDAR_END}(?!${CLOSE}?${EXTENSION})`;
const WHOLE_DATE = `(?:${DATE_SEPARATORS.map(separator => `(?:[1１][7-9７-９]|[2２][01０１])${DIGIT}{2}${separator}${MONTH}${separator}${DAY}|` +
  `(?:${MONTH}${separator}${DAY}|${DAY}${separator}${MONTH})${separator}${YEAR}`).join("|")}|[1１]${DIGIT}{2}${SLASH}${MONTH_DAY})`;
const WHOLE_CLOCK = `${DIGIT}{1,2}${COLON}${DIGIT}{2}(?:${COLON}${DIGIT}{2})?`;
const CLOCK_AFTER_DATE = `(?:(?:T|${SPACE})${WHOLE_CLOCK})?`;
const CLOCKS_AFTER_DATE = `(?:(?:T|${SPACE})${WHOLE_CLOCK}(?:${RANGE}${WHOLE_CLOCK}|Z|${SIGN}${DIGIT}{2}${COLON}?${DIGIT}{2})?)?`;
const DATE_IN_BRACKETS = `${OPEN}(?:(?:${[
  `${WHOLE_DATE}${CLOCK_AFTER_DATE}(?:${RANGE}|\\s*${SLASH}\\s*)${WHOLE_DATE}`,
  SHORT_DATE_RANGE,
  `${FULL_DATE}(?:${RANGE}${DAY})?`,
  `${MONTH_DAY}${RANGE}${MONTH_DAY}(?:${SLASH}${YEAR})?`,
  `${YEAR_MONTH}${RANGE}${YEAR_MONTH}`,
  `${MONTH_YEAR}${RANGE}${MONTH_YEAR}`,
].join("|")})${CLOCKS_AFTER_DATE}${LAST_DIGITS}${DATE_END}|(?:${WHOLE_DATE}${CLOCK_AFTER_DATE}|${MONTH_DAY_BEFORE_DATE_OR_PHONE})${DATE_END})`;
const DATES_IN_BRACKETS = new RegExp(DATE_IN_BRACKETS, "giu");
// Every date in brackets starts like this. What follows it does not count here: an e-mail address after it is masked first.
const HAS_DATE_IN_BRACKETS = new RegExp(`${OPEN}(?:${WHOLE_DATE}|${FULL_DATE}|${MONTH_DAY}|${YEAR_MONTH}|${MONTH_YEAR})`, "iu");
const WHITESPACE = /\s+/gu;
const MIN_PHONE_DIGITS = 7;
const PHONE_DIGITS = new RegExp(`${DIGIT}{${MIN_PHONE_DIGITS}}`, "u");
// Only PHONE, CONTACT_LITERAL and YEAR_RANGE can supply the accepted run.
// In each, digit gaps contain no letters except the range connector to/至/到.
const PHONE_CANDIDATE = new RegExp(
  String.raw`${DIGIT}(?:(?:[^\p{L}\p{Nd}]|[to至到])*${DIGIT}){${MIN_PHONE_DIGITS - 1}}`, "iu",
);
const LAST_PHONE_DIGIT = /\p{Nd}(\P{Nd}*)$/u;
const PHONE_STOP = /[。！？!?、]/u;
const AREA_CODE_BEFORE_YEAR = /(?:^|\s)(?:[(（][0-9０-９]{1,4}[)）]|[0-9０-９]{1,4})$/u;

/** @param {string} text @param {number} start */
function hasPhoneWordInClause(text, start) {
  // Extra context keeps word and abbreviation boundaries intact at the cutoff.
  const from = Math.max(0, start - 34);
  const prefix = text.slice(from, start + 1);
  let clauseStart = Math.max(0, start - from - 30);
  for (const match of prefix.matchAll(CLAUSE_END)) clauseStart = Math.max(clauseStart, match.index + 1);
  for (const match of prefix.matchAll(PHONE_WORD_IN_CLAUSE)) {
    if (match.index >= clauseStart && match.index + match[0].length <= start - from) return true;
  }
  return false;
}

/** @param {RegExpExecArray} match @param {string} text @param {RegExp} cue @param {RegExp} extension */
function isYearRange(match, text, cue, extension) {
  const { firstYear, lastYear } = match.groups ?? {};
  cue.lastIndex = match.index;
  extension.lastIndex = match.index + match[0].length;
  return Number(firstYear?.normalize("NFKC")) <= Number(lastYear?.normalize("NFKC")) &&
    !cue.test(text) && !extension.test(text);
}

/** @typedef {{start: number, end: number}} ContactSpan */

const EMAIL_ATOM = /[\p{L}\p{M}\p{N}.．!#$%&'*+/=?^_`{|}~-]/u.source;
const EMAIL_DOMAIN = /[\p{L}\p{M}\p{N}-]+(?:[.．][\p{L}\p{M}\p{N}-]+)*|\[(?:\d{1,3}(?:\.\d{1,3}){3}|IPv6:[0-9a-f:.]+)\]/u.source;
const EMAIL_AT = "[@＠]";
const HAS_EMAIL_AT = new RegExp(EMAIL_AT, "u");
const ADDRESS_DOMAIN = `${EMAIL_AT}(?:${EMAIL_DOMAIN})`;
const UNQUOTED_EMAIL = `${EMAIL_ATOM}+${ADDRESS_DOMAIN}`;
const QUOTE = /(?<!\\)\\*"/u.source;
const EMAIL_OR_QUOTE = new RegExp(`((?<!${EMAIL_ATOM})${UNQUOTED_EMAIL})|${QUOTE}`, "giu");
const QUOTED_DOMAIN = new RegExp(ADDRESS_DOMAIN, "iyu");
const ADJACENT_EMAIL = new RegExp(UNQUOTED_EMAIL, "iyu");
const NUMERIC_DOMAIN_END = /[@＠.．]\p{Nd}+$/u;
/** @param {string} text @returns {Iterable<ContactSpan>} */
function emails(text) {
  if (!HAS_EMAIL_AT.test(text)) return [];
  const tokens = new RegExp(EMAIL_OR_QUOTE);
  const domain = new RegExp(QUOTED_DOMAIN);
  const adjacent = new RegExp(ADJACENT_EMAIL);
  /** @type {number[]} */
  const quotes = [];
  /** @type {ContactSpan[]} */
  const spans = [];
  /** @param {number} start @param {number} end */
  function unquoted(start, end) {
    if (NUMERIC_DOMAIN_END.test(text.slice(start, end))) return;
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
      if (start === undefined || !domain.test(text) || NUMERIC_DOMAIN_END.test(text.slice(end, domain.lastIndex))) {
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

const IDENTIFIER_CONNECTORS = String.raw`(?:\s*(?:編號|號碼|號|是|\b(?:number|no|ref|id|is)\b\.?|[#:：]))*\s*(?:[a-z]{1,4}[${DASH}])?`;
const IDENTIFIER_CUE = new RegExp(String.raw`(?<=(?:訂單|統編|統一編號|案號|發票|\b(?:isbn|order|invoice)\b)${IDENTIFIER_CONNECTORS})`, "iyu");
const MODEL_CUE = new RegExp(String.raw`(?<=(?:型號|\b(?:model|serial|part|sku)\b)${IDENTIFIER_CONNECTORS})`, "iyu");
const IDENTIFIER_RUN = new RegExp(`^${DIGIT}+(?:${TIGHT}${DIGIT}+)*`, "u");
const MOBILE_SEPARATOR = String.raw`(?:${TIGHT}|\s|${OPEN}|${CLOSE})*`;
const TAIWAN_MOBILE = new RegExp(`^[0０]${MOBILE_SEPARATOR}[9９](?:${MOBILE_SEPARATOR}${DIGIT}){8}(?!${DIGIT}|${TIGHT}${DIGIT})`, "u");

/** @param {RegExpExecArray | null} match */
function isNumberRange(match) {
  if (!match) return false;
  const [, first, separator, last] = match;
  const from = first.normalize("NFKC");
  const to = last.normalize("NFKC");
  if (separator.normalize("NFKC") === "-") {
    return /^[12]\d{3}$/u.test(from) && /^\d{4}$/u.test(to) && from >= "1000" && from <= to && to <= "2099";
  }
  const [firstWhole, firstFraction = ""] = from.split(".");
  const [lastWhole, lastFraction = ""] = to.split(".");
  const firstDigits = firstWhole.length + firstFraction.length;
  const lastDigits = lastWhole.length + lastFraction.length;
  if (firstDigits > 4 || firstDigits !== lastDigits) return false;
  const firstInteger = firstWhole.replace(/^0+(?=\d)/u, "");
  const lastInteger = lastWhole.replace(/^0+(?=\d)/u, "");
  if (firstInteger.length !== lastInteger.length) return firstInteger.length < lastInteger.length;
  if (firstInteger !== lastInteger) return firstInteger < lastInteger;
  const scale = Math.max(firstFraction.length, lastFraction.length);
  return firstFraction.padEnd(scale, "0") <= lastFraction.padEnd(scale, "0");
}

/** @param {string} run */
function isCountingSequence(run) {
  if (!COUNTING_GROUPS.test(run)) return false;
  const values = run.normalize("NFKC").split(/ +/u).map(Number);
  const step = values[1] - values[0];
  return Math.abs(step) === 1 && values.slice(1).every((value, index) => value - values[index] === step);
}

/** @param {string} text @param {number} from @param {number} to */
function* phones(text, from, to) {
  let chunk = text.slice(from, to);
  if (!PHONE_CANDIDATE.test(chunk)) return;
  // Keep the first hard stop after the final digit in the regex input. No
  // phone token, literal, extension or bound can consume or look past it.
  const tail = LAST_PHONE_DIGIT.exec(chunk)?.[1];
  const stop = tail?.search(PHONE_STOP) ?? -1;
  if (tail !== undefined && stop >= 0) chunk = chunk.slice(0, chunk.length - tail.length + stop + 1);
  const tokens = new RegExp(TOKEN);
  const literal = new RegExp(WHOLE_LITERAL);
  const identifier = new RegExp(IDENTIFIER_CUE);
  const model = new RegExp(MODEL_CUE);
  const extension = new RegExp(AFTER_PHONE);
  const cue = new RegExp(PHONE_CUE);
  const glued = new RegExp(GLUED_PHONE_END);
  const rangeAfter = new RegExp(RANGE_CONNECTOR_AFTER);
  const separated = new RegExp(SEPARATED_RANGE);
  const amount = new RegExp(WRAPPED_AMOUNT);
  /** @type {ContactSpan | undefined} */
  let previous;
  for (let match; (match = tokens.exec(chunk));) {
    const { 0: token, groups } = match;
    let start = match.index;
    if (groups?.literal) {
      if (groups.contactLiteral) {
        if (!hasPhoneWordInClause(text, from + start)) continue;
      } else if (!groups.years || isYearRange(match, chunk, cue, extension)) continue;
    }
    if (groups?.years && /^fy/iu.test(token)) start += 2;
    identifier.lastIndex = start;
    if (identifier.test(chunk) && !TAIWAN_MOBILE.test(token)) {
      const first = IDENTIFIER_RUN.exec(chunk.slice(start, tokens.lastIndex));
      if (first) {
        tokens.lastIndex = start + first[0].length;
        continue;
      }
    }
    let end = tokens.lastIndex;
    const plus = token.search(/[+＋]/u);
    const marked = MARKED_PHONE.test(token);
    const areaCode = PARENTHESIZED_AREA_CODE.test(token);
    if (!groups?.years && !marked) {
      for (const space of token.matchAll(WHITESPACE)) {
        if (plus >= 0 && plus < space.index) break;
        if ("+＋".includes(token[space.index - 1])) continue;
        literal.lastIndex = start + space.index + space[0].length;
        const next = literal.exec(chunk);
        if (!next) {
          // A short fraction followed by a balanced decimal amount is two
          // literals, even when the second contains a three- or four-digit group.
          amount.lastIndex = start + space.index + space[0].length;
          if (space.index > 7 || !amount.test(chunk) || !FRACTION.test(token.slice(0, space.index)) ||
              hasPhoneWordInClause(text, from + start)) continue;
        }
        if (next?.groups?.contactLiteral && (areaCode || hasPhoneWordInClause(text, from + next.index))) continue;
        if (next?.groups?.years) {
          const prefix = token.slice(0, space.index);
          if (AREA_CODE_BEFORE_YEAR.test(prefix.slice(-7)) || !isYearRange(next, chunk, cue, extension) ||
              !/^(?:\D*\p{Nd}){7}/u.test(prefix)) continue;
        }
        end = start + space.index;
        break;
      }
    }
    rangeAfter.lastIndex = end;
    if (rangeAfter.test(chunk)) {
      separated.lastIndex = start;
      const range = separated.exec(chunk);
      if (range && isNumberRange(range)) {
        if (plus < 0 && !marked && !areaCode && !hasPhoneWordInClause(text, from + start)) {
          tokens.lastIndex = separated.lastIndex;
          continue;
        }
        end = separated.lastIndex;
      }
    }
    extension.lastIndex = end;
    let extended = extension.test(chunk);
    glued.lastIndex = end;
    if (!extended && plus < 0 && !marked && !areaCode && glued.test(chunk)) {
      let lastSpace;
      for (const space of chunk.slice(start, end).matchAll(WHITESPACE)) lastSpace = space.index;
      if (lastSpace !== undefined && !hasPhoneWordInClause(text, from + start)) {
        end = start + lastSpace;
        extension.lastIndex = end;
        extended = extension.test(chunk);
      }
    }
    const run = chunk.slice(start, end);
    const digits = run.replace(/[^\p{Nd}]/gu, "");
    const bareShort = run === digits && /^\p{Nd}{7}$/u.test(digits) && !isDecimalZero(String.fromCodePoint(digits.codePointAt(0) ?? 0));
    tokens.lastIndex = end;
    if (!PHONE_DIGITS.test(digits) || bareShort) continue;
    glued.lastIndex = end;
    model.lastIndex = start;
    const modelNumber = model.test(chunk) && !TAIWAN_MOBILE.test(run);
    const literalRun = !extended && plus < 0 && !marked && !areaCode && (
      glued.test(chunk) || isNumberRange(NUMBER_RANGE.exec(run)) || isCountingSequence(run) || modelNumber
    );
    if (literalRun && !hasPhoneWordInClause(text, from + start)) {
      if (modelNumber) {
        const first = IDENTIFIER_RUN.exec(run);
        if (first) tokens.lastIndex = start + first[0].length;
      }
      continue;
    }
    const wrapped = /^[(（][\p{Nd}]+$/u.test(run);
    if (extended) end = extension.lastIndex;
    else if (!wrapped && /[)）]/u.test(chunk[end] ?? "") &&
        (run.match(/[(（]/gu)?.length ?? 0) > (run.match(/[)）]/gu)?.length ?? 0)) end++;
    tokens.lastIndex = end;
    if (!extended && run === digits && /^\p{Nd}{8}$/u.test(digits) &&
        !isDecimalZero(String.fromCodePoint(digits.codePointAt(0) ?? 0)) &&
        !hasPhoneWordInClause(text, from + start)) continue;
    const span = { start: from + start + Number(wrapped && !extended), end: from + end };
    if (previous && /^\s+$/u.test(text.slice(previous.end, span.start))) previous.end = span.end;
    else {
      if (previous) yield previous;
      previous = span;
    }
  }
  if (previous) yield previous;
}

/** @param {string} text */
const digitsIn = text => text.replace(/\P{Nd}/gu, "").length;

/** Where the first closing bracket without an opening one stands.
 * @param {string} text
 */
function unopenedBracket(text) {
  let open = 0;
  for (const { 0: bracket, index } of text.matchAll(/[()（）]/gu)) {
    open += /[(（]/u.test(bracket) ? 1 : -1;
    if (open < 0) return index;
  }
  return -1;
}

/** The phones of version 1 without the dates in brackets. Seven or more digits next to such a date
 * stay masked, also where version 1 would keep them on their own.
 * @param {string} text @param {number} from @param {number} to @returns {Iterable<ContactSpan>}
 */
function* phonesV2(text, from, to) {
  const chunk = text.slice(from, to);
  const dates = new RegExp(DATES_IN_BRACKETS);
  let date = dates.exec(chunk);
  if (!date) return yield* phones(text, from, to);
  for (const span of phones(text, from, to)) {
    while (date && from + dates.lastIndex <= span.start) date = dates.exec(chunk);
    if (!date || from + date.index >= span.end) {
      yield span;
      continue;
    }
    let { start } = span;
    while (start < span.end) {
      const rest = text.slice(start, date ? Math.min(from + date.index, span.end) : span.end);
      const digits = /(?:[+＋]\s*)?[(（]?\p{Nd}.*[\p{Nd})）]/su.exec(rest);
      if (digits && digitsIn(digits[0]) >= MIN_PHONE_DIGITS) {
        const first = start + digits.index;
        // What follows the last digit of a span, as in "ext. 5", belongs to it, but not the closing bracket of the date.
        const last = start + rest.length === span.end ? span.end : first + digits[0].length;
        const closing = unopenedBracket(text.slice(first, last));
        yield { start: first, end: closing >= 0 && digitsIn(text.slice(first + closing, last)) < MIN_PHONE_DIGITS ? first + closing : last };
      }
      if (!date || from + date.index >= span.end) break;
      start = from + dates.lastIndex;
      if (start < span.end) date = dates.exec(chunk);
    }
  }
}

/** @param {string} text @param {typeof phones} [phonesOf] @returns {Iterable<ContactSpan>} */
export function* contactSpans(text, phonesOf = phones) {
  let offset = 0;
  for (const span of emails(text)) {
    yield* phonesOf(text, offset, span.start);
    yield span;
    offset = span.end;
  }
  yield* phonesOf(text, offset, text.length);
}

/** @param {string} text @param {typeof phones} phonesOf */
function maskContactsAndSecrets(text, phonesOf) {
  for (;;) {
    const masks = memorySecretMasks(text);
    const credentials = urlCredentialMasks(text);
    for (const { start, end } of contactSpans(text, phonesOf)) {
      // The password and host together would otherwise look like an email.
      if (!credentials.some(([from, to]) => from <= start && start < to)) masks.push([start, end]);
    }
    const next = applyMasks(text, mergeMasks([...masks, ...credentials]));
    if (next === text) return text;
    text = next;
  }
}

/** Frozen version 1, including its contact and secret rules. Add a new version for rule changes.
 * @param {string} text
 */
function maskMemoryTextV1(text) {
  return maskContactsAndSecrets(text, phones);
}

/** Frozen version 2: version 1 without the dates in brackets. It is version 1 for a text without such a date.
 * @param {string} text
 */
function maskMemoryTextV2(text) {
  return maskContactsAndSecrets(text, phonesV2);
}

/** Whether version 2 can leave more of this text than version 1.
 * @param {string} text
 */
function mayDifferInVersion2(text) {
  return HAS_DATE_IN_BRACKETS.test(text) && PHONE_CANDIDATE.test(text);
}

const TRIGGERS = Object.freeze([
  Object.freeze(new RegExp(EMAIL_AT, "u")),
  Object.freeze(new RegExp(DIGIT, "u")),
  ...MEMORY_SECRET_TRIGGERS_V1,
]);

/** Oldest first. New text uses the last version. What was stored or forgotten under
 * an earlier version is still compared with that version.
 * @type {readonly Readonly<{version: number, mask: (text: string) => string, triggers: readonly RegExp[]}>[]}
 */
export const MEMORY_MASK_RULES = Object.freeze([
  Object.freeze({ version: 1, mask: maskMemoryTextV1, triggers: TRIGGERS }),
  Object.freeze({ version: 2, mask: maskMemoryTextV2, triggers: TRIGGERS }),
]);

/** @param {string} text */
export function maskMemoryText(text) {
  return MEMORY_MASK_RULES[MEMORY_MASK_RULES.length - 1].mask(text);
}

/** @param {string} text */
export function mayMaskMemoryText(text) {
  return MEMORY_MASK_RULES.some(({ triggers }) => triggers.some(trigger => trigger.test(text)));
}

export const MASKED_MEMORY_MAX_UNITS = 600;
export const KEYLESS_MASK_WORK_UNITS = 1_048_576;
const maskWorkExhausted = {};

/** @param {string} cleaned */
function unmaskedMemoryText(cleaned) {
  return cleaned.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

/** @param {string} raw */
export function exceedsMaskedMemoryLimit(raw) {
  const cleaned = cleanContent(raw);
  const unmasked = unmaskedMemoryText(cleaned);
  return unmasked.length > MASKED_MEMORY_MAX_UNITS && normalizeMemoryText(cleaned) !== unmasked;
}

/** @param {string} first */
function collapseSpaces(first) {
  const collapsed = first.replace(/\s+/gu, " ").trim();
  return collapsed;
}

/** @param {string} normalized @param {(text: string) => string} mask
 * @param {string} [unmasked] The already collapsed normalized input, when available.
 */
function normalizedMemoryMaskPasses(normalized, mask, unmasked) {
  const first = mask(normalized);
  const collapsed = first === normalized && unmasked !== undefined
    ? unmasked : collapseSpaces(first);
  const second = collapsed === normalized ? first : mask(collapsed);
  return { normalized, first, collapsed, second };
}

/** @param {string} raw @param {(text: string) => string} mask */
function memoryMaskPasses(raw, mask) {
  return normalizedMemoryMaskPasses(raw.normalize("NFKC"), mask);
}

/** @param {string} text
 * @param {Set<string>} [wholeSpellings] Collects the existing whole-text spellings for callers that use them separately.
 * @param {number} [workLimit] Read-time budget. A null result withholds the whole Raw message.
 */
export function maskedComparisonTexts(text, wholeSpellings, workLimit) {
  try {
    return comparisonSpellings(text, wholeSpellings, workLimit);
  } catch (error) {
    if (error !== maskWorkExhausted) throw error;
    return null;
  }
}

/** @param {string} text */
function hasPossibleV1Mask(text) {
  return HAS_EMAIL_AT.test(text) || PHONE_CANDIDATE.test(text) || mayHaveMemorySecretV1(text);
}

/** @param {string} text @param {string} source @param {ReturnType<typeof sentencesOf>} sentences
 * @param {number | undefined} remaining
 */
function canSkipComparisonMasks(text, source, sentences, remaining) {
  // With no cleaning or preserved fullwidth stops, source is NFKC. Its
  // substrings remain NFKC, and collapsing whitespace cannot add any of the
  // necessary mask syntax tested here. Version 2 needs the same syntax.
  if (MEMORY_MASK_RULES.length !== 2 || MEMORY_MASK_RULES[0].mask !== maskMemoryTextV1 || MEMORY_MASK_RULES[1].mask !== maskMemoryTextV2 ||
      source.includes("．") || cleanContent(text) !== text ||
      hasPossibleV1Mask(text) || (source !== text && hasPossibleV1Mask(source))) return false;
  if (remaining === undefined) return true;

  // The whole pass charges raw, normalized and collapsed spellings at
  // most once each. A run charges its original span and at most two masks
  // at that same length or shorter. Include runs that would break or dedupe.
  let bound = text.length + 2 * source.length;
  let starts = 0;
  let ends = 0;
  for (const { start, end } of sentences ?? []) {
    ends++;
    starts += start;
    bound += 3 * (ends * end - starts);
  }
  return remaining >= bound;
}

/** @param {string} text @param {Set<string> | undefined} wholeSpellings @param {number} [remaining] */
function comparisonSpellings(text, wholeSpellings, remaining) {
  const sentences = sentencesOf(text);
  // Use the same source spelling as sentencesOf, which preserves fullwidth periods.
  const source = text.split("．").map(part => part.normalize("NFKC")).join("．");
  if (canSkipComparisonMasks(text, source, sentences, remaining)) return [];
  /** @param {string} input */
  function charge(input) {
    if (remaining === undefined) return;
    remaining -= input.length;
    if (remaining < 0) throw maskWorkExhausted;
  }
  /** @type {Set<string>} */
  const spellings = new Set();
  const read = wholeSpellings instanceof ReadSpellings ? wholeSpellings : undefined;
  const cleaned = cleanContent(text);
  // Without a date in brackets, version 2 gives what version 1 gave.
  const versions = mayDifferInVersion2(text) || mayDifferInVersion2(cleaned.normalize("NFKC")) ? MEMORY_MASK_RULES : MEMORY_MASK_RULES.slice(0, 1);
  const masks = versions.map(({ mask, triggers, version }) =>
    (/** @type {string} */ input) => {
      if (mask === maskMemoryTextV1 && !/[@＠\p{Nd}]/u.test(input) && !mayHaveMemorySecretV1(input)) return input;
      if (!triggers.some(trigger => trigger.test(input))) return input;
      // Charge even on a hit. Phone matching can depend on the entire input. A later version masks
      // the inputs that version 1 was charged for, so the limit bounds its work as well.
      if (mask === maskMemoryTextV1) charge(input);
      // Only the memory comparison spelling uses this mask. Digest aliases
      // (core, hosted-v1 and engine-legacy) run in separate pipelines.
      if (!read || mask !== maskMemoryTextV1) return mask(input);
      return read.v1.apply(input, mask, version, "memory-comparison", read.scopeKey);
    });
  for (const mask of masks) {
    const rawMasked = mask(text);
    spellings.add(rawMasked);
    const { normalized, first, collapsed, second } = memoryMaskPasses(cleaned,
      input => input === text ? rawMasked : mask(input));
    if (first !== normalized) spellings.add(first);
    // Whitespace collapse can expose a mask or finish the spelling of an earlier mask.
    if (first !== normalized || second !== collapsed) spellings.add(second);
  }
  spellings.delete(text);
  if (wholeSpellings) {
    for (const spelling of spellings) wholeSpellings.add(spelling);
  }
  if (!sentences?.length) return [...spellings];
  const runs = new Set([text]);
  for (let first = 0; first < sentences.length; first++) {
    for (let last = first; last < sentences.length; last++) {
      const run = source.slice(sentences[first].start, sentences[last].end);
      const normalized = cleanContent(run).normalize("NFKC");
      const unmasked = normalized.replace(/\s+/gu, " ").trim();
      if (unmasked.length > MASKED_MEMORY_MAX_UNITS) break;
      charge(run);
      if (runs.has(run)) continue;
      runs.add(run);
      for (const mask of masks.length > 1 && !mayDifferInVersion2(normalized) ? masks.slice(0, 1) : masks) {
        const { first, collapsed, second } = normalizedMemoryMaskPasses(normalized, mask, unmasked);
        if (second !== run && (first !== normalized || second !== collapsed)) spellings.add(second);
      }
    }
  }
  spellings.delete(text);
  return [...spellings];
}

/** Normalize a new memory while keeping the historical fingerprint pipelines independent.
 * @param {string} raw
 */
export function prepareMemoryText(raw) {
  return normalizeMemoryText(cleanContent(raw));
}

/** @param {string} raw */
export function normalizeMemoryText(raw) {
  return memoryMaskPasses(raw, maskMemoryText).second;
}

/** What the earlier versions made of a new memory, where that differs from `text`. Something that was
 * forgotten under one of them is known by that spelling only.
 * @param {string} raw @param {string} text The new memory, as `prepareMemoryText` gives it.
 */
export function earlierMemoryTexts(raw, text) {
  const cleaned = cleanContent(raw);
  if (!mayDifferInVersion2(cleaned.normalize("NFKC"))) return [];
  const texts = new Set(MEMORY_MASK_RULES.slice(0, -1).map(({ mask }) => memoryMaskPasses(cleaned, mask).second));
  texts.delete(text);
  return [...texts];
}
