import { CoreError } from "../errors.mjs";

export const PRIVACY_REDACTION_VERSIONS = Object.freeze({ v1: 1, hostedCurrent: 2, core: 3 });
export const REDACT_CORE_POLICY = "union";

const REPLACEMENT = "[REDACTED]";
const PEM_START = "-----BEGIN";
const PEM = new RegExp(String.raw`${PEM_START}(?: [A-Z]+)? PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z]+)? PRIVATE KEY-----`, "g");
const API_KEY = /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/g;
const V1_PAT = /\bcrn_pat_[a-f0-9]{32,}\b/gi;
const WEB_PAT = /(?<![A-Za-z0-9_-])crn_pat_[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g;
const CLI_PAT = /\bcrn_pat_[a-f0-9]{64}\b/gi;
const QUOTED_OAUTH =
  /((["'])(?:access_token|refresh_token|id_token|client_secret)\2\s*:\s*)(["'])(?:\\.|(?!\3)[^\\])+\3/gis;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+\/-]{12,}=*\b/gi;
const ASSIGNMENT =
  /\b((?:[a-z][a-z0-9_]*_)?(?:api[_-]?(?:key|token)|access[_-]?token|auth[_-]?token|client[_-]?secret|password)\s*[:=]\s*)["']?[^\s"']{8,}["']?/gi;

const COMMON_SUFFIX = [
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  BEARER,
  ASSIGNMENT,
];

// Frozen v1. Keep the patterns and their order for historical fingerprints.
const V1_RULES = [PEM, API_KEY, V1_PAT, ...COMMON_SUFFIX];
const HOSTED_RULES = [QUOTED_OAUTH, PEM, API_KEY, WEB_PAT, CLI_PAT, ...COMMON_SUFFIX];
// A necessary literal from each historical rule. Underscore covers PATs,
// OAuth names, and assignment prefixes without reproducing word boundaries.
const HISTORICAL_SECRET_CUE = /-----BEGIN|(?:sk|rk|pk)-|_|akia|eyj|bearer|api|access|auth|client|password/iu;

/** @param {string} text */
export function mayHaveHistoricalSecret(text) {
  return HISTORICAL_SECRET_CUE.test(text);
}

/** @param {RegExp} rule */
function replacementFor(rule) {
  if (rule === QUOTED_OAUTH) return `$1$3${REPLACEMENT}$3`;
  if (rule === ASSIGNMENT) return `$1${REPLACEMENT}`;
  return REPLACEMENT;
}

/** @param {unknown} text @param {RegExp[]} rules */
function redact(text, rules) {
  if (typeof text !== "string") throw new CoreError("invalid_input");
  return HISTORICAL_SECRET_CUE.test(text)
    ? rules.reduce((value, rule) => value.replace(rule, replacementFor(rule)), text)
    : text;
}

/** @param {unknown} text */
export function redactV1(text) {
  return redact(text, V1_RULES);
}

/** @param {unknown} text */
export function redactHostedCurrent(text) {
  return redact(text, HOSTED_RULES);
}

/** @typedef {[start: number, end: number]} Mask */

/** @param {Mask[]} ranges @returns {Mask[]} */
export function mergeMasks(ranges) {
  ranges.sort((a, b) => a[0] - b[0]);
  /** @type {Mask[]} */
  const merged = [];
  for (const [start, end] of ranges) {
    const last = merged.at(-1);
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** @param {string} text @param {Mask[]} masks */
export function applyMasks(text, masks) {
  let offset = 0;
  const parts = [];
  for (const [start, end] of masks) {
    parts.push(text.slice(offset, start), REPLACEMENT);
    offset = end;
  }
  return parts.join("") + text.slice(offset);
}

/** Maps successive offsets in masked text to the corresponding original spans.
 * @param {Mask[]} masks
 */
function originalOffsets(masks) {
  let index = 0;
  let shift = 0;
  /** @param {number} offset @param {boolean} isEnd */
  return (offset, isEnd) => {
    for (; index < masks.length; index++) {
      const [start, end] = masks[index];
      const markerStart = start + shift;
      if (offset <= markerStart) break;
      if (offset < markerStart + REPLACEMENT.length) return isEnd ? end : start;
      shift += REPLACEMENT.length - (end - start);
    }
    return offset - shift;
  };
}

/** @param {string} text @param {RegExp[]} rules @param {Set<string>} [secrets] @returns {Mask[]} */
function traceMasks(text, rules, secrets) {
  let value = text;
  /** @type {Mask[]} */
  let masks = [];
  for (const rule of rules) {
    const originalOffset = originalOffsets(masks);
    /** @type {Mask[]} */
    const added = [];
    for (const match of value.matchAll(rule)) {
      const offset = /** @type {number} */ (match.index);
      const prefix = rule === QUOTED_OAUTH ? match[1].length + 1 : rule === ASSIGNMENT ? match[1].length : 0;
      const suffix = rule === QUOTED_OAUTH ? 1 : 0;
      const start = originalOffset(offset + prefix, false);
      const end = originalOffset(offset + match[0].length - suffix, true);
      added.push([start, end]);
      if (secrets) {
        let secret = match[0].slice(prefix, match[0].length - suffix);
        if (rule === ASSIGNMENT) {
          secret = secret.replace(/^["']|["']$/gu, "");
          // An unquoted match can run through sentence punctuation. A prose
          // copy of the value need not have the same trailing punctuation.
          const value = secret.replace(/[.,;:!?]+$/u, "");
          if (value.length >= 8 && value !== REPLACEMENT) secrets.add(value);
        }
        if (rule === BEARER) secret = secret.replace(/^Bearer\s+/iu, "");
        if (rule === PEM) secret = secret.slice(secret.indexOf("-----", 5) + 5, secret.lastIndexOf("-----END")).trim();
        if (!secret || secret === REPLACEMENT) continue;
        secrets.add(secret);
        // A masked assignment can include punctuation absent from a surviving copy.
        for (const [run] of secret.matchAll(/[A-Za-z0-9_\-+/=.]{4,}/gu)) {
          const trimmed = run.replace(/^[_\-+/=.]+|[_\-+/=.]+$/gu, "");
          secrets.add(trimmed.length >= 4 ? trimmed : run);
        }
      }
    }
    if (added.length) {
      masks = mergeMasks([...masks, ...added]);
      value = value.replace(rule, replacementFor(rule));
    }
  }
  return masks;
}

/** @param {string} text @param {Set<string>} [secrets] @returns {Mask[]} */
function unionMasks(text, secrets) {
  if (!HISTORICAL_SECRET_CUE.test(text)) return [];
  return mergeMasks([...traceMasks(text, V1_RULES, secrets), ...traceMasks(text, HOSTED_RULES, secrets)]);
}

/** One pass of the core policy, with positions in the original text.
 * @param {string} text
 * @returns {Mask[]}
 */
export function coreRedactionMasks(text) {
  return unionMasks(text);
}

/** @param {string} text @param {Set<string>} [secrets] */
function redactUnion(text, secrets) {
  // Each policy sees the original input. A replacement in one policy can hide
  // the boundary or quotes that the other policy needs to find a secret.
  // Repeat because replacements can expose new boundaries in the combined output.
  let value = text;
  while (true) {
    const masked = applyMasks(value, unionMasks(value, secrets));
    if (masked === value) return masked;
    value = masked;
  }
}

/** @param {unknown} text */
export function redactCore(text) {
  if (typeof text !== "string") throw new CoreError("invalid_input");
  return redactUnion(text);
}

/** @param {string} text @param {Set<string>} values */
export function collectRedactedSecretValues(text, values) {
  redactUnion(text, values);
}

const MEMORY_PEM = new RegExp(String.raw`${PEM_START}(?: [A-Z0-9-]+)* PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z0-9-]+)* PRIVATE KEY-----`, "gu");
const SECRET_TOKENS = [
  MEMORY_PEM,
  /\b(?:(?:sk|rk|pk)-|(?:sk|rk)_live_|(?:ghp|gho|ghu|ghs|github_pat)_|xox[abposr]-)[A-Za-z0-9_-]+/gu,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[A-Za-z0-9_-]{35}\b/gu,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu,
];
const URL_SCHEME_SEPARATOR = "://";
const URL_CREDENTIALS = new RegExp(String.raw`\b[a-z][a-z0-9+.-]*${URL_SCHEME_SEPARATOR}(?<value>[^\s:/@]+:[^\s/@]+)(?=@)`, "giu");
const MEMORY_BEARER = /(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/giu;
const ENGLISH_PASSWORD = String.raw`\b(?:password|passwd|pwd)`;
const CHINESE_PASSWORD = "(?:密碼|口令)";
const CUES = new RegExp(
  String.raw`(?:${ENGLISH_PASSWORD}|${CHINESE_PASSWORD}|\b(?:api_key|apikey|token|secret|access_key|[a-z][a-z0-9_]*_(?:key|token|secret)))(?<assignment>[^\S\r\n]*[:=：]\s*)` +
  String.raw`|(?:${ENGLISH_PASSWORD}[^\S\r\n]+(?:(?<english>(?:(?:for|to|of|on)(?:[^\S\r\n]+[\p{L}\p{N}][\p{L}\p{M}\p{N}'’_-]*){1,5}?[^\S\r\n]+)?(?:is|was)\b)[^\S\r\n]*)?` +
  String.raw`|${CHINESE_PASSWORD}(?:[^\S\r\n]*(?<chinese>是|為|改成|改為|設成|設為|換成)[^\S\r\n]*|[^\S\r\n]+))(?<colon>[:：][^\S\r\n]*)?`,
  "giu",
);
const CUE_VALUE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"']+/suy;
const VERB_COLON_VALUE = /(?<quoted>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|「[^「」\r\n]+」)|[^\s"「」，、。；：！？][^\s「」，、。；：！？]*/suy;
const VERB_COLON_PUNCTUATION = /(?<![".,;:!?，、。；：！？…])[".,;:!?，、。；：！？…]+$/u;
const CJK_SCRIPT = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}`;
const CJK_PUNCTUATION = String.raw`\u3000-\u303f\ufe10-\ufe1f\ufe30-\ufe4f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65`;
const CJK_START = new RegExp(`^[${CJK_SCRIPT}${CJK_PUNCTUATION}]`, "u");
const PASSWORD_QUOTES = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|「[^「」\r\n]+」|『[^『』\r\n]+』|“[^“”\r\n]+”|‘[^‘’\r\n]+’|\x60[^\x60\r\n]+\x60`;
const PASSWORD_QUOTE_BOUNDARIES = String.raw`「」『』“”\x60`;
const PASSWORD_QUOTE_MARKS = `"'‘’${PASSWORD_QUOTE_BOUNDARIES}`;
const PASSWORD_VALUE = new RegExp(String.raw`(?<quoted>${PASSWORD_QUOTES})|(?<leadingQuote>[${PASSWORD_QUOTE_MARKS}])?(?<unquoted>[^\s${PASSWORD_QUOTE_MARKS}][^\s${CJK_SCRIPT}${PASSWORD_QUOTE_BOUNDARIES}、。]*)[${PASSWORD_QUOTE_BOUNDARIES}]?`, "suy");
const PASSWORD_PUNCTUATION_MARKS = String.raw`.,;:!?)\]}，、。；：！？…）］｝〉》】〕`;
const PASSWORD_PUNCTUATION = new RegExp(`(?<!["${PASSWORD_PUNCTUATION_MARKS}])["${PASSWORD_PUNCTUATION_MARKS}]+$`, "u");
const PASSWORD_FALLBACK_CLOSE = new RegExp(`[${PASSWORD_QUOTE_MARKS}](?=[${PASSWORD_PUNCTUATION_MARKS}]*$)`, "u");
const PASSWORD_SHAPE = new RegExp(String.raw`[^\p{L}\p{M}\s${PASSWORD_QUOTE_MARKS}\p{Pd}\u2212]`, "u");

// The extra V1 memory rules require a token prefix, a password cue, or a
// URL separator. These search needles also survive whitespace collapse.
const EXTRA_MEMORY_SECRET_CUE = /xox|asia|aiza|passwd|pwd|密碼|口令|token|secret|key/iu;

/** @param {string} text */
export function mayHaveMemorySecretV1(text) {
  return HISTORICAL_SECRET_CUE.test(text) || EXTRA_MEMORY_SECRET_CUE.test(text) ||
    text.includes(URL_SCHEME_SEPARATOR);
}

export const MEMORY_SECRET_TRIGGERS_V1 = Object.freeze([
  new RegExp(PEM_START, "u"),
  new RegExp(URL_SCHEME_SEPARATOR, "u"),
  ...[...new Set([...V1_RULES, ...HOSTED_RULES, ...SECRET_TOKENS, MEMORY_BEARER, CUES])]
    .filter(rule => rule !== PEM && rule !== MEMORY_PEM),
].map(rule => Object.freeze(new RegExp(rule.source, rule.flags.replace("g", "")))));

/** @param {string} text @returns {import("./redact.mjs").Mask[]} */
export function memorySecretMasks(text) {
  if (!mayHaveMemorySecretV1(text)) return [];
  const masks = coreRedactionMasks(text);
  for (const token of SECRET_TOKENS) {
    for (const { index, 0: value } of text.matchAll(token)) {
      masks.push([index, index + value.length]);
    }
  }
  const tokenStarts = new Set(masks.map(([start]) => start));
  for (const { index, 0: value, 1: prefix } of text.matchAll(MEMORY_BEARER)) {
    const start = tokenStarts.has(index + prefix.length) ? index + prefix.length : index;
    masks.push([start, index + value.replace(/\.+$/u, "").length]);
  }
  const assignments = new RegExp(CUE_VALUE);
  const verbColon = new RegExp(VERB_COLON_VALUE);
  const passwords = new RegExp(PASSWORD_VALUE);
  for (const { index, 0: cue, groups } of text.matchAll(CUES)) {
    const assignment = groups?.assignment !== undefined;
    const sentence = groups?.english || groups?.chinese;
    const pattern = assignment ? assignments : groups?.colon ? verbColon : passwords;
    pattern.lastIndex = index + cue.length;
    const match = pattern.exec(text);
    if (!match) continue;
    const quoted = match.groups?.quoted !== undefined;
    const leadingQuote = match.groups?.leadingQuote ?? "";
    const fallbackValue = leadingQuote ? match[0].slice(leadingQuote.length) : "";
    const closingQuote = leadingQuote ? PASSWORD_FALLBACK_CLOSE.exec(fallbackValue) : null;
    const body = assignment ? match[0].replace(/^["']|["']$/gu, "") :
      quoted ? match[0].slice(1, -1) :
      closingQuote ? fallbackValue.slice(0, closingQuote.index) : match.groups?.unquoted ?? match[0];
    if (assignment) {
      if (body !== REPLACEMENT) masks.push([match.index, pattern.lastIndex]);
      continue;
    }
    const punctuation = (groups?.colon ? VERB_COLON_PUNCTUATION : PASSWORD_PUNCTUATION).exec(body)?.[0] ?? "";
    const value = body.slice(0, body.length - punctuation.length);
    if (value === REPLACEMENT || (body.startsWith(REPLACEMENT) &&
        body.length - punctuation.length <= REPLACEMENT.length)) continue;
    if (!groups?.colon) {
      if (sentence && ((!quoted && CJK_START.test(value)) || !/^.{4}/su.test(value))) continue;
      if (!PASSWORD_SHAPE.test(value)) continue;
    }
    const terminal = groups?.colon ? "" : /^[!?！？]+/u.exec(punctuation)?.[0] ?? "";
    const end = quoted || !value ? pattern.lastIndex :
      match.index + leadingQuote.length + (closingQuote ? closingQuote.index + 1 : value.length + terminal.length);
    masks.push([match.index, end]);
  }
  return masks.filter(([start, end]) =>
    text.slice(start, end).replace(/^["']|["']$/gu, "") !== REPLACEMENT);
}

/** @param {string} text @returns {Mask[]} */
export function urlCredentialMasks(text) {
  return Array.from(text.matchAll(URL_CREDENTIALS), ({ index, 0: match, groups }) =>
    [index + match.length - (groups?.value.length ?? 0), index + match.length]);
}

/** @param {string} text */
export function maskSecrets(text) {
  for (;;) {
    const next = applyMasks(text, mergeMasks([...memorySecretMasks(text), ...urlCredentialMasks(text)]));
    if (next === text) return text;
    text = next;
  }
}
