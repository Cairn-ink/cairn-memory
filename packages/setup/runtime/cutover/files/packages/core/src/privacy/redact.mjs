import { CoreError } from "../errors.mjs";

export const PRIVACY_REDACTION_VERSIONS = Object.freeze({ v1: 1, hostedCurrent: 2, core: 3 });
export const REDACT_CORE_POLICY = "union";

const REPLACEMENT = "[REDACTED]";
const PEM = /-----BEGIN(?: [A-Z]+)? PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z]+)? PRIVATE KEY-----/g;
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

/** @param {RegExp} rule */
function replacementFor(rule) {
  if (rule === QUOTED_OAUTH) return `$1$3${REPLACEMENT}$3`;
  if (rule === ASSIGNMENT) return `$1${REPLACEMENT}`;
  return REPLACEMENT;
}

/** @param {unknown} text @param {RegExp[]} rules */
function redact(text, rules) {
  if (typeof text !== "string") throw new CoreError("invalid_input");
  return rules.reduce((value, rule) => value.replace(rule, replacementFor(rule)), text);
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

const SECRET_TOKENS = [
  /-----BEGIN(?: [A-Z0-9-]+)* PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z0-9-]+)* PRIVATE KEY-----/gu,
  /\b(?:(?:sk|rk|pk)-|(?:sk|rk)_live_|(?:ghp|gho|ghu|ghs|github_pat)_|xox[abposr]-)[A-Za-z0-9_-]+/gu,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[A-Za-z0-9_-]{35}\b/gu,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu,
];
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/(?<value>[^\s:/@]+:[^\s/@]+)(?=@)/giu;
const CUES = /(?:\b(?:password|passwd|pwd)(?:[^\S\r\n]*[:=：]\s*|[^\S\r\n]+)|(?:密碼|口令)(?:[^\S\r\n]*[:=：]\s*|[^\S\r\n]+)|\b(?:api_key|apikey|token|secret|access_key|[a-z][a-z0-9_]*_(?:key|token|secret))[^\S\r\n]*[:=：]\s*)/giu;
const CUE_VALUE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"']+/suy;

/** @param {string} text @returns {import("./redact.mjs").Mask[]} */
export function memorySecretMasks(text) {
  const masks = coreRedactionMasks(text);
  for (const token of SECRET_TOKENS) {
    for (const { index, 0: value } of text.matchAll(token)) {
      masks.push([index, index + value.length]);
    }
  }
  const tokenStarts = new Set(masks.map(([start]) => start));
  for (const { index, 0: value, 1: prefix } of text.matchAll(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/giu)) {
    const start = tokenStarts.has(index + prefix.length) ? index + prefix.length : index;
    masks.push([start, index + value.replace(/\.+$/u, "").length]);
  }
  const values = new RegExp(CUE_VALUE);
  for (const { index, 0: cue } of text.matchAll(CUES)) {
    values.lastIndex = index + cue.length;
    const match = values.exec(text);
    if (!match) continue;
    const value = match[0].replace(/^["']|["']$/gu, "");
    if (value !== REPLACEMENT) masks.push([match.index, values.lastIndex]);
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
