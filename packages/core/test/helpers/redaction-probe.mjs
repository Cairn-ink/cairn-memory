// Copies of the privacy modules for redaction tests, loaded through a module hook:
// `current` exports their private rules, and `loadOriginal()` also puts back the patterns
// that the linear private-key, URL-credential and bearer scans replaced.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

export const ORIGINAL = Object.freeze({
  PEM: String.raw`const PEM = new RegExp(String.raw` + "`${PEM_START}(?: [A-Z]+)? PRIVATE KEY-----[\\s\\S]*?-----END(?: [A-Z]+)? PRIVATE KEY-----`" + `, "g");`,
  MEMORY_PEM: String.raw`const MEMORY_PEM = new RegExp(String.raw` +
    "`${PEM_START}(?: [A-Z0-9-]+)* PRIVATE KEY-----[\\s\\S]*?-----END(?: [A-Z0-9-]+)* PRIVATE KEY-----`" + `, "gu");`,
  URL_CREDENTIALS: String.raw`const URL_CREDENTIALS = new RegExp(String.raw` +
    "`\\b[a-z][a-z0-9+.-]*${URL_SCHEME_SEPARATOR}(?<value>[^\\s:/@]+:[^\\s/@]+)(?=@)`" + `, "giu");`,
  bearerTail: String.raw`index + value.replace(/\.+$/u, "").length`,
});
/** The original patterns themselves, for comparing one rule at a time. */
export const ORIGINAL_PATTERNS = Object.freeze({
  PEM: /-----BEGIN(?: [A-Z]+)? PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z]+)? PRIVATE KEY-----/g,
  MEMORY_PEM: /-----BEGIN(?: [A-Z0-9-]+)* PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z0-9-]+)* PRIVATE KEY-----/gu,
  URL_CREDENTIALS: /\b[a-z][a-z0-9+.-]*:\/\/(?<value>[^\s:/@]+:[^\s/@]+)(?=@)/giu,
  bearerTail: /\.+$/u,
});

const privacy = new URL("../../src/privacy/", import.meta.url);
const expose = {
  "redact.mjs": "PEM MEMORY_PEM SECRET_TOKENS URL_CREDENTIALS MEMORY_BEARER CUES CUE_VALUE VERB_COLON_VALUE " +
    "VERB_COLON_PUNCTUATION CJK_START PASSWORD_VALUE PASSWORD_PUNCTUATION PASSWORD_FALLBACK_CLOSE PASSWORD_SHAPE " +
    "PEM_START URL_SCHEME_SEPARATOR lengthWithoutTrailingDots",
  "text.mjs": "PHONE_CUE PHONE_WORD_IN_CLAUSE CLAUSE_END TOKEN MARKED_PHONE PARENTHESIZED_AREA_CODE GLUED_PHONE_END " +
    "NUMBER_RANGE RANGE_CONNECTOR_AFTER SEPARATED_RANGE FRACTION WRAPPED_AMOUNT COUNTING_GROUPS WHOLE_LITERAL AFTER_PHONE " +
    "WHITESPACE PHONE_DIGITS AREA_CODE_BEFORE_YEAR EMAIL_OR_QUOTE QUOTED_DOMAIN ADJACENT_EMAIL NUMERIC_DOMAIN_END " +
    "IDENTIFIER_CUE MODEL_CUE IDENTIFIER_RUN TAIWAN_MOBILE",
};
const CURRENT = "?redaction-current";
const ORIGINAL_QUERY = "?redaction-original";

/** @param {string} source @param {RegExp} pattern @param {string} replacement */
function replaceOnce(source, pattern, replacement) {
  assert.equal(source.match(new RegExp(pattern.source, "gm"))?.length, 1, `one ${pattern}`);
  return source.replace(new RegExp(pattern.source, "m"), () => replacement);
}

/** @param {string} file @param {string} source */
function originalSource(file, source) {
  if (file === "text.mjs") return replaceOnce(source, /from "\.\/redact\.mjs";$/, `from "./redact.mjs${ORIGINAL_QUERY}";`);
  for (const name of ["PEM", "MEMORY_PEM", "URL_CREDENTIALS"]) {
    source = replaceOnce(source, new RegExp(`^const ${name} = .*;$`), ORIGINAL[name]);
  }
  return replaceOnce(source, /index \+ lengthWithoutTrailingDots\(value\)/, ORIGINAL.bearerTail);
}

/** Loads both privacy modules under `query`, with hooks registered only while they load. @param {string} query */
async function load(query) {
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      const file = Object.keys(expose).find(name => url === new URL(name, privacy).href + query);
      if (!file) return result;
      const source = String(result.source);
      const body = query === ORIGINAL_QUERY ? originalSource(file, source) : source;
      return { ...result, source: `${body}\nexport { ${expose[file].split(" ").join(", ")} };\n` };
    },
  });
  try {
    const [redact, text] = await Promise.all(["redact.mjs", "text.mjs"].map(file => import(new URL(file + query, privacy).href)));
    return Object.freeze({ redact, text });
  } finally {
    hooks.deregister();
  }
}

/** The privacy modules as they are, with their private rules exported. */
export const current = await load(CURRENT);

/** The same modules with the replaced patterns put back. */
export async function loadOriginal() {
  const original = await load(ORIGINAL_QUERY);
  for (const name of ["PEM", "MEMORY_PEM", "URL_CREDENTIALS"]) {
    const { source, flags } = original.redact[name];
    assert.deepEqual({ source, flags }, { source: ORIGINAL_PATTERNS[name].source, flags: ORIGINAL_PATTERNS[name].flags }, name);
  }
  return original;
}
