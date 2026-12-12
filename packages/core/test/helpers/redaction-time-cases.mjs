// Adversarial inputs for every redaction and mask rule on the read-time mask path.
// Each case names the backtracking it aims at. Private rules are read through probe
// copies of the modules, so the modules under test keep their own exports.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { current } from "./redaction-probe.mjs";

const privacy = new URL("../../src/privacy/", import.meta.url);
const files = { L: "legacy-passages.mjs", R: "redact.mjs", T: "text.mjs" };
const source = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, readFileSync(new URL(file, privacy), "utf8")]));
const R = current.redact;
const T = current.text;

/** The regex literal on the one source line containing `anchor`. */
function inline(file, anchor, ordinal = 0) {
  const lines = source[file].split("\n").filter(line => line.includes(anchor));
  assert.equal(lines.length, 1, `one line holds ${anchor}`);
  const found = [...lines[0].matchAll(/\/((?:\\.|[^/\\])+)\/([gisuy]+)\b/g)][ordinal];
  assert.ok(found, `a regex literal follows ${anchor}`);
  return new RegExp(found[1], found[2]);
}

/** @typedef {{ name: string, rule: RegExp | Function | { blocks: Function }, note: string, repeat: string,
 *   prefix: string, suffix: string, atEnd: boolean, call?: "split" | "match" | "replace" }} TimeCase */
/** @type {TimeCase[]} */
export const timeCases = [];
function add(name, rule, note, repeat, prefix = "", suffix = "", atEnd = false, call = undefined) {
  assert.ok(rule instanceof RegExp || typeof rule === "function" || typeof rule?.blocks === "function", name);
  timeCases.push({ name, rule, note, repeat, prefix, suffix, atEnd, call });
}
const named = (module, name, ...args) => add(name, module[name], ...args);
function copy(module, name, file) {
  const original = timeCases.find(entry => entry.name === name);
  assert.ok(source[file].includes(`new RegExp(${name})`) && module[name] === original.rule, name);
  add(`${name} copy`, new RegExp(module[name]), original.note, original.repeat, original.prefix, original.suffix, original.atEnd);
}

const pem = ["Repeated complete BEGIN headers without END", "-----BEGIN PRIVATE KEY-----"];
const headerNames = ["Header names that are themselves BEGIN markers, with no PRIVATE KEY", " -----BEGIN", "-----BEGIN"];
const token = ["Long token body up to a disallowed byte", "a_-", "sk-", "!"];
const fixed = ["Repeated one-short fixed-width values", "AKIA000000000000000 "];
const jwt = ["Long second field missing final separator", "a", "eyJabc."];
const bearer = ["Long blank gap before a short value", " ", "Bearer", "abc"];
const cues = ["Repeated field segments without a cue suffix", "x_", "", "z"];
const quoted = ["Unclosed quote with repeated escapes", "\\x", '"', "x"];
const punct = ["Long punctuation run before a final letter", "!", "", "x"];
const start = ["Repeated incomplete BEGIN markers", "-----BEGI"];
const scheme = ["Repeated incomplete separators", ":/"];
const strip = ["Unquoted body with no closing quote", "a", '"', "b"];

add("legacy leading space", inline("L", "spaceBefore: start >"), "Leading nonspace before a long blank run", " ", "a");
named(R, "PEM", ...pem);
named(R, "MEMORY_PEM", ...pem);
add("MEMORY_PEM header names", R.MEMORY_PEM, ...headerNames);
// With a footer present, the memory rule reads the names instead of stopping early.
// The suffix starts with a name letter, so the names stay joined whatever the cut.
add("MEMORY_PEM long names", R.MEMORY_PEM, "One header with a long run of names, then a footer", " A", "-----BEGIN",
  "A PRIVATE KEY-----\nX\n-----END PRIVATE KEY-----");
add("MEMORY_PEM joined blocks", R.MEMORY_PEM, "Headers and footers joined by single spaces, so each is a name of the one before",
  "-----BEGIN PRIVATE KEY----- -----END PRIVATE KEY----- ");
add("MEMORY_PEM keyless footers", R.MEMORY_PEM, "A header, then footer markers whose names hold no key, then a real footer",
  "-----END X ", "-----BEGIN PRIVATE KEY-----\n", "\n-----END PRIVATE KEY-----");
add("SECRET_TOKENS[1]", R.SECRET_TOKENS[1], ...token);
add("SECRET_TOKENS[2]", R.SECRET_TOKENS[2], ...fixed);
add("SECRET_TOKENS[3]", R.SECRET_TOKENS[3], ...jwt);
named(R, "URL_CREDENTIALS", "Dotted scheme with incomplete separator", "a.", "", ":/");
add("URL_CREDENTIALS separator", R.URL_CREDENTIALS, "Dotted scheme, separator, password with no host", "a.", "", "://u:p");
add("URL_CREDENTIALS late scheme start", R.URL_CREDENTIALS, "A long run of dashes before the scheme's first letter, then a credential",
  "-", "", "a://u:p@h");
add("urlCredentialMasks", R.urlCredentialMasks, "Dotted scheme with incomplete separator", "a.", "", ":/");
add("maskMemoryText scheme run", T.maskMemoryText, "Dotted scheme with incomplete separator", "a.", "", "://");
named(R, "MEMORY_BEARER", ...bearer);
named(R, "CUES", ...cues);
named(R, "CUE_VALUE", ...quoted);
named(R, "VERB_COLON_VALUE", "Missing CJK closing quote", "x", "「");
named(R, "VERB_COLON_PUNCTUATION", ...punct);
named(R, "CJK_START", "Non-CJK first letter before CJK run", "中", "A");
named(R, "PASSWORD_VALUE", ...quoted);
named(R, "PASSWORD_PUNCTUATION", ...punct);
named(R, "PASSWORD_FALLBACK_CLOSE", "Quote then punctuation without a valid end", ".", '"', "z");
named(R, "PASSWORD_SHAPE", "Long string of excluded letters and marks", "a中");
add("BEGIN trigger", new RegExp(R.PEM_START, "u"), ...start);
add("Scheme trigger", new RegExp(R.URL_SCHEME_SEPARATOR, "u"), ...scheme);
const triggers = [
  ["BEGIN", ...start], ["Scheme", ...scheme],
  ["API_KEY", "Long body ending away from word boundary", "-", "sk-", "!"],
  ["V1_PAT", "Hex run with wrong word boundary", "a", "crn_pat_", "x"],
  ["Host token", "One-short host token prefixes", "ghp_" + "x".repeat(19) + " "],
  ["Cloud token", ...fixed],
  ["Three fields", "Long second field without separator", "b", "eyJaaaaaaaaaa."],
  ["BEARER", ...bearer], ["ASSIGNMENT", ...cues],
  ["QUOTED_OAUTH", "Escapes without end quote", "\\x", '"id_token":"', "x"],
  ["WEB_PAT", "Overlong fixed-width values", "crn_pat_" + "x".repeat(33) + " "],
  ["CLI_PAT", "One-short hexadecimal values", "crn_pat_" + "a".repeat(63) + " "],
  ["Secret 1", ...token], ["Secret 2", ...fixed], ["Secret 3", ...jwt],
  ["MEMORY_BEARER", ...bearer], ["CUES", ...cues],
];
assert.equal(R.MEMORY_SECRET_TRIGGERS_V1.length, triggers.length);
triggers.forEach(([name, ...args], index) => add(`trigger ${name}`, R.MEMORY_SECRET_TRIGGERS_V1[index], ...args));
add("memorySecretMasks bearer dots", R.memorySecretMasks, "Bearer token of dots ending in a letter", ".", "Bearer ", "x");
add("memorySecretMasks bearer trailing dots", R.memorySecretMasks, "Bearer token ending in a long run of dots", ".",
  "Bearer abcdefghijkl");
copy(R, "CUE_VALUE", "R");
copy(R, "VERB_COLON_VALUE", "R");
copy(R, "PASSWORD_VALUE", "R");
add("assignment quotes", inline("R", "body = assignment ?"), ...strip);
add("minimum length", inline("R", "sentence && ((!quoted"), "Four-character test across line breaks", "\n");
add("terminal marks", inline("R", "const terminal = groups"), "Long terminal mark run stopping at letter", "!？", "", "a");
add("mask quotes", inline("R", "text.slice(start, end).replace("), ...strip);

named(T, "PHONE_CUE", "Long connector lookbehind without phone word", " ", "x", "", true);
named(T, "PHONE_WORD_IN_CLAUSE", "Long gap before incomplete number word", " ", "my", "numbe");
named(T, "CLAUSE_END", "Repeated dotted exceptions with spaces", "tel. ");
named(T, "TOKEN", "Long digit run with incomplete literal suffix", "1", "", ":");
named(T, "MARKED_PHONE", "Long digit prefix without area marker", "0", "", " (1");
named(T, "PARENTHESIZED_AREA_CODE", "Long gap without a following digit", " ", "(12)", "x");
named(T, "GLUED_PHONE_END", "Dash before non-Latin letter", "中", "-");
named(T, "NUMBER_RANGE", "Long second number before wrong final letter", "1", "1 to ", "x");
named(T, "RANGE_CONNECTOR_AFTER", "Long blank run before incomplete connector", " ", "", "t");
named(T, "SEPARATED_RANGE", "Long second number before invalid boundary", "1", "1 to ", "x");
named(T, "FRACTION", "Overlong denominator", "1", "12345/");
named(T, "WRAPPED_AMOUNT", "Too many fractional digits", "0", "(0.", ")");
named(T, "COUNTING_GROUPS", "Repeated short groups with trailing non-digit", "1 ", "", "x");
named(T, "WHOLE_LITERAL", "Long number before bad literal end", "2", "", "z");
named(T, "AFTER_PHONE", "Extension missing digits after spaces", " ", "ext.", "x");
named(T, "WHITESPACE", "Long mixed whitespace before a letter", " \t", "", "x");
named(T, "PHONE_DIGITS", "Repeated six-digit groups", "123456 ");
named(T, "AREA_CODE_BEFORE_YEAR", "Repeated unmatched area groups", " (1234");
named(T, "EMAIL_OR_QUOTE", "Long local part missing domain", "a", "", "@");
named(T, "QUOTED_DOMAIN", "Many domain labels with dangling dot", "a.", "@", ".");
named(T, "ADJACENT_EMAIL", "Long local part without separator", "a");
named(T, "NUMERIC_DOMAIN_END", "Long numeric suffix failing at last letter", "1", "@", "z");
copy(T, "EMAIL_OR_QUOTE", "T");
copy(T, "QUOTED_DOMAIN", "T");
copy(T, "ADJACENT_EMAIL", "T");
named(T, "IDENTIFIER_CUE", "Backward connector chain without identifier word", " #", "z", "", true);
named(T, "MODEL_CUE", "Backward connector chain without model word", " :", "z", "", true);
named(T, "IDENTIFIER_RUN", "Repeated tight digit groups then a dangling separator", "1-", "", "-");
named(T, "TAIWAN_MOBILE", "Separator run before missing last digit", "-", "091234567", "x");
add("from year", inline("T", "from >= "), "Overlong year beginning with one", "1");
add("to year", inline("T", "from >= ", 1), "Overlong four-digit year", "2");
add("from zeros", inline("T", "firstWhole.replace("), "Zero run ending at a letter", "0", "", "x", false, "replace");
add("to zeros", inline("T", "lastWhole.replace("), "Zero run ending at a letter", "0", "", "x", false, "replace");
add("digit spaces", inline("T", "split(/ +/"), "Long separator between two digits", " ", "1", "2", false, "split");
for (const name of ["TOKEN", "WHOLE_LITERAL", "IDENTIFIER_CUE", "MODEL_CUE", "AFTER_PHONE", "PHONE_CUE",
  "GLUED_PHONE_END", "RANGE_CONNECTOR_AFTER", "SEPARATED_RANGE", "WRAPPED_AMOUNT"]) copy(T, name, "T");
add("fiscal year", inline("T", "years && /^fy"), "First character only of FY", "f");
add("plus sign", inline("T", "token.search("), "Long run without plus", "-");
add("seven digits", inline("T", "test(prefix)) continue;"), "Six digits and a long gap without seventh", " ", "123456", "x");
add("nondigits", inline("T", "const digits = run.replace("), "Many non-digit replacements", "-");
add("bare seven", inline("T", "const bareShort ="), "Overlong seven-digit group", "1");
add("wrapped digits", inline("T", "const wrapped = /^"), "Long wrapped digits before closing mark", "1", "(", ")");
add("closing mark", inline("T", "else if (!wrapped &&"), "No closing parentheses", "(");
add("opening marks", inline("T", "run.match("), "All opening markers", "(", "", "", false, "match");
add("closing marks", inline("T", "run.match(", 1), "All closing markers", ")", "", "", false, "match");
add("bare eight", inline("T", "if (!extended && run ==="), "Overlong eight-digit group", "1");
add("span gap", inline("T", "if (previous && /^"), "Long gap ending in a nonspace", " ", "", "x");
add("at trigger", T.MEMORY_MASK_RULES[0].triggers[0], "No at sign", "a");
add("digit trigger", T.MEMORY_MASK_RULES[0].triggers[1], "No decimal digit", "a");
add("normalized spaces", inline("T", "return cleaned.normalize("), "Mixed space run to collapse", " \t\n");
add("collapsed spaces", inline("T", "const collapsed = first.replace("), "Mixed space run to collapse", " \t\n");
add("memorySecretMasks", R.memorySecretMasks, ...pem);
add("maskMemoryText", T.maskMemoryText, ...pem);
add("maskedComparisonTexts", T.maskedComparisonTexts, ...pem);
// Multi-line headers collapse into one line before the second mask pass.
add("maskMemoryText after whitespace collapse",
  text => T.maskMemoryText(text.replace(/\s+/gu, " ").trim()), "Newline-separated BEGIN headers, collapsed",
  "-----BEGIN PRIVATE KEY-----\n");
assert.equal(timeCases.length, 116);

/** The adversarial input for a case, exactly `length` UTF-16 units long. */
export function caseInput({ repeat, prefix, suffix }, length) {
  const fill = length - prefix.length - suffix.length;
  const input = prefix + repeat.repeat(Math.ceil(fill / repeat.length)).slice(0, fill) + suffix;
  assert.equal(input.length, length);
  return input;
}

/** One call of the rule on its input, as the mask path calls it. */
export function caseCall(entry, input) {
  const { rule, atEnd, call } = entry;
  if (typeof rule === "function") return () => rule(input);
  if (typeof rule.blocks === "function") return () => [...rule.blocks(input)].length;
  if (rule.sticky) return () => { rule.lastIndex = atEnd ? input.length : 0; return rule.exec(input); };
  if (call === "split") return () => input.split(rule);
  if (call === "match") return () => input.match(rule);
  if (rule.global || call === "replace") return () => input.replace(rule, "");
  return () => rule.test(input);
}

/** Cases also timed on a larger input, where a quadratic version of their rule is far past the bound. */
export const largeCaseNames = Object.freeze(["PEM", "MEMORY_PEM", "MEMORY_PEM header names", "MEMORY_PEM long names",
  "MEMORY_PEM joined blocks", "MEMORY_PEM keyless footers", "URL_CREDENTIALS",
  "URL_CREDENTIALS separator", "URL_CREDENTIALS late scheme start", "memorySecretMasks bearer dots",
  "memorySecretMasks bearer trailing dots"]);
for (const name of largeCaseNames) assert.ok(timeCases.some(entry => entry.name === name), name);
