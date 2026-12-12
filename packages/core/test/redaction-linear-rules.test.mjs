import assert from "node:assert/strict";
import { test } from "node:test";
import { maskMemoryText } from "@cairn-ink/core";
import { current, loadOriginal, ORIGINAL_PATTERNS } from "./helpers/redaction-probe.mjs";

// The linear scans must give the same matches, masks and redacted text as the patterns
// they replaced. `original` is the same modules with those patterns put back. Inputs stay
// short, because the original patterns take polynomial time.

const original = await loadOriginal();
const { PEM, MEMORY_PEM, URL_CREDENTIALS, lengthWithoutTrailingDots } = current.redact;
for (const name of ["PEM", "MEMORY_PEM", "URL_CREDENTIALS"]) assert.ok(!(current.redact[name] instanceof RegExp), name);
const blocks = (rule, text) => [...rule.blocks(text)].map(({ index, 0: match, groups }) => [index, match, groups?.value]);
const matches = (pattern, text) => [...text.matchAll(pattern)].map(({ index, 0: match, groups }) => [index, match, groups?.value]);

function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (next, list) => list[Math.floor(next() * list.length)];

const body = ["FAKEKEYBODYAAAABBBBCCCCDDDD0001", "FAKEKEYBODYEEEEFFFFGGGGHHHH0002"];
const block = (name, newline = "\n") =>
  `-----BEGIN ${name}PRIVATE KEY-----${newline}${body.join(newline)}${newline}-----END ${name}PRIVATE KEY-----`;
const keyTexts = [
  ...["", "RSA ", "EC ", "DSA ", "OPENSSH ", "ENCRYPTED ", "X9-62 ", "A B C "].flatMap(name =>
    [block(name), block(name, " "), block(name, "\r\n"), `Here it is: ${block(name)} thanks.`]),
  `${block("")}\n\n${block("RSA ")}`,
  `${block("EC ")} then ${block("", " ")}`,
  `${block("")}${block("RSA ")}`,
  "-----BEGIN PRIVATE KEY-----\nFAKEKEYBODYAAAA\n(the rest was cut off)",
  "FAKEKEYBODYAAAA\n-----END PRIVATE KEY-----",
  "-----BEGIN Rsa PRIVATE KEY-----\nFAKE\n-----END Rsa PRIVATE KEY-----",
  "-----BEGIN rsa private key-----\nFAKE\n-----END rsa private key-----",
  `-----BEGIN PRIVATE KEY-----\nFAKE\n${block("RSA ")}`,
  "-----BEGIN RSA PRIVATE KEY-----\nFAKE\n-----END EC PRIVATE KEY-----",
  "-----BEGIN PUBLIC KEY-----\nFAKE\n-----END PUBLIC KEY-----",
  // Names that hold dashes, markers or a second PRIVATE KEY-----.
  "-----BEGIN PRIVATE KEY----- -----END PRIVATE KEY----- PRIVATE KEY-----",
  "-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY----- SECRET PRIVATE KEY-----",
  "-----BEGIN A -----BEGIN B PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----",
  "-----BEGIN PRIVATE KEY----------END PRIVATE KEY-----",
  "-----BEGIN PRIVATE KEY-----X -----END PRIVATE KEY-----Y",
  "-----BEGIN PRIVATE KEY----- PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----",
  "-----BEGIN PRIVATE KEY-----  -----END PRIVATE KEY-----",
  "x-----BEGIN PRIVATE KEY-----y-----END PRIVATE KEY-----z",
  "------BEGIN PRIVATE KEY------\nFAKE\n------END PRIVATE KEY------",
  "",
];

const keyNoise = ["-", "--", "-----", " ", "  ", "\n", "\r\n", "FAKEBODY", "é", "😀", "KEY-----", " PRIVATE", " KEY", "x"];
const keyNames = [" RSA", " EC", " OPENSSH", " A-B", " X--Y", " Z----", " Q-----", " 9", " PRIVATE", " KEY", " KEY-----",
  " -----BEGIN", " -----END", " PRIVATE KEY-----"];

/** Headers, footers and noise in random order, with names that test where a header can end. */
function keyText(next) {
  let text = "";
  for (let parts = 1 + Math.floor(next() * 8); parts > 0; parts--) {
    const roll = next();
    if (roll < 0.6) {
      let name = "";
      for (let words = Math.floor(next() * 4); words > 0; words--) name += pick(next, keyNames);
      text += `-----${roll < 0.3 ? "BEGIN" : "END"}${name} PRIVATE KEY-----`;
    } else {
      text += pick(next, keyNoise);
    }
  }
  return text;
}

test("PEM and MEMORY_PEM find the same blocks as the patterns they replaced", () => {
  for (const text of keyTexts) {
    assert.deepEqual(blocks(PEM, text), matches(ORIGINAL_PATTERNS.PEM, text), text);
    assert.deepEqual(blocks(MEMORY_PEM, text), matches(ORIGINAL_PATTERNS.MEMORY_PEM, text), text);
  }
  const next = random(0x5eed);
  const found = { PEM: 0, MEMORY_PEM: 0 };
  for (let count = 0; count < 6000; count++) {
    const text = keyText(next);
    for (const [name, rule] of [["PEM", PEM], ["MEMORY_PEM", MEMORY_PEM]]) {
      const actual = blocks(rule, text);
      assert.deepEqual(actual, matches(ORIGINAL_PATTERNS[name], text), `${name} ${JSON.stringify(text)}`);
      found[name] += actual.length;
    }
  }
  assert.ok(found.PEM > 500 && found.MEMORY_PEM > 1000, JSON.stringify(found));
});

const urlTexts = [
  "https://user:pass@example.com/path", "postgres://u:p@h:5432/db", "HTTPS://USER:PASS@HOST", "git+ssh://a:b@c",
  "x.y-z+w://a:b@c", "1http://a:b@c", "_http://a:b@c", ".http://a:b@c", "a-b://u:p@h", "\u017Ftp://a:b@c",
  "\u212Aey://a:b@c", "é http://a:b@c", "éhttp://a:b@c", "😀http://a:b@c", "http://u:p😀@h", "http://:p@h", "http://u:@h",
  "http://u:p:q@h", "http://u:p/q@h", "http://u:p@h@i", "http://u:p", "://u:p@h", "http:/u:p@h", "http//u:p@h",
  "http://a:b@http://c:d@e", "see http://a:b@c and ftp://d:e@f.", "a.b.c://u:p@h", "a://a://a://b:c@d", "http://u p:q@h",
  "http://u:p q@h", "mailto:a@b", "http://u%40:p%3A@h", "Http://U:P@H", "", "http://u:p@",
];
const urlNoise = ["a", "Z", "\u017F", "\u212A", "1", "_", ".", "+", "-", ":", "/", "@", " ", "://", "é", "😀", "\n"];
const run = (next, alphabet, longest) => {
  let text = "";
  for (let length = Math.floor(next() * longest); length > 0; length--) text += pick(next, alphabet);
  return text;
};

/** URL-shaped pieces with edge characters in the scheme, user and password, between noise. */
function urlText(next) {
  let text = "";
  for (let parts = 1 + Math.floor(next() * 4); parts > 0; parts--) {
    if (next() < 0.6) {
      text += pick(next, ["", "", " ", "1", "_", ".", "+", "-", "é", "\u017F", "a."]) + pick(next, ["http", "a", "Z", "x.y", "\u212A", ""]) +
        pick(next, ["://", "://", "://", ":/"]) + pick(next, ["u", "us", "😀", "%", "", "u/", "u "]) + pick(next, [":", ":", ":", ""]) +
        pick(next, ["p", "pa", ":p", "😀", "", "p/", "p@", "p q"]) + pick(next, ["@", "@", "@", "/", ""]);
    } else {
      text += run(next, urlNoise, 4);
    }
  }
  return text;
}

test("URL_CREDENTIALS finds the same passwords as the pattern it replaced", () => {
  for (const text of urlTexts) assert.deepEqual(blocks(URL_CREDENTIALS, text), matches(ORIGINAL_PATTERNS.URL_CREDENTIALS, text), text);
  const next = random(0xc0ffee);
  let found = 0;
  for (let count = 0; count < 6000; count++) {
    const text = urlText(next);
    const actual = blocks(URL_CREDENTIALS, text);
    assert.deepEqual(actual, matches(ORIGINAL_PATTERNS.URL_CREDENTIALS, text), JSON.stringify(text));
    found += actual.length;
  }
  assert.ok(found > 600, `${found} passwords`);
});

test("a bearer token loses the same trailing dots as before", () => {
  const values = ["", ".", "...", "abc", "abc.", "abc...", ".abc", "a.b.c", "a.b.c..", "…", "abc…", "abc. ", "abc.\n", "😀..."];
  const next = random(0xbea7e7);
  for (let count = 0; count < 2000; count++) {
    let value = "";
    for (let length = Math.floor(next() * 10); length > 0; length--) value += pick(next, [".", ".", "a", "=", "-", "\n", "😀"]);
    values.push(value);
  }
  for (const value of values) {
    assert.equal(lengthWithoutTrailingDots(value), value.replace(ORIGINAL_PATTERNS.bearerTail, "").length, JSON.stringify(value));
  }
});

const pieces = [...keyTexts.slice(0, 12), ...urlTexts.slice(0, 12), "Bearer abcdefghijklmnop", "Bearer abcdefghijkl....",
  "Bearer ............x", "bearer ABCDEFGHIJKLMNOP.", "Authorization: Bearer abc.def.ghi.jkl...", "password: hunter22xx",
  `api_key=${["sk", "FAKEFAKEFAKEFAKE1234"].join("-")}`, "email me at a@b.co", "call 0912-345-678", "\n", " ", "。", "-----BEGIN", "-----END",
  " PRIVATE KEY-----", "://", "@", "....", "token: \"abc...\""];
const surfaces = {
  memorySecretMasks: module => module.redact.memorySecretMasks,
  urlCredentialMasks: module => module.redact.urlCredentialMasks,
  maskSecrets: module => module.redact.maskSecrets,
  redactV1: module => module.redact.redactV1,
  redactHostedCurrent: module => module.redact.redactHostedCurrent,
  redactCore: module => module.redact.redactCore,
  maskMemoryText: module => module.text.maskMemoryText,
  maskedComparisonTexts: module => module.text.maskedComparisonTexts,
};

test("every redaction and mask function gives the same result as with the replaced patterns", () => {
  const next = random(0x1a7e);
  const texts = [...pieces];
  for (let count = 0; count < 1500; count++) {
    let text = "";
    for (let parts = 1 + Math.floor(next() * 5); parts > 0; parts--) text += pick(next, pieces);
    texts.push(text);
  }
  let changed = 0;
  for (const text of texts) {
    for (const [name, surface] of Object.entries(surfaces)) {
      const actual = surface(current)(text);
      assert.deepEqual(actual, surface(original)(text), `${name} ${JSON.stringify(text)}`);
      if (name === "maskMemoryText" && actual !== text) changed++;
    }
  }
  assert.ok(changed > 1000, `${changed} texts masked`);
});

test("a key after sixteen million words is found as before", () => {
  // Past the size of any per-word table a scan might build.
  const text = "Z ".repeat(16_777_211) + "-----BEGIN - PRIVATE KEY----------END PRIVATE KEY-----";
  const expected = matches(ORIGINAL_PATTERNS.MEMORY_PEM, text);
  assert.equal(expected.length, 1);
  assert.deepEqual(blocks(MEMORY_PEM, text), expected);
  assert.deepEqual(current.redact.memorySecretMasks(text), original.redact.memorySecretMasks(text));
});

test("a key header with millions of names is masked whole", () => {
  // The replaced pattern ran out of stack on this many names and masked nothing.
  const text = "-----BEGIN" + " A".repeat(3_400_000) + " PRIVATE KEY----------END PRIVATE KEY-----";
  assert.deepEqual(blocks(MEMORY_PEM, text), [[0, text, undefined]]);
  assert.deepEqual(current.redact.memorySecretMasks(text), [[0, text.length]]);
  assert.equal(maskMemoryText(text), "[REDACTED]");
});

test("a key whose name has digits and dashes is masked by the memory rule", () => {
  // Only the memory rule accepts this name, so a list that used the other rule would miss it.
  const text = "-----BEGIN X9-62 PRIVATE KEY-----\nFAKE\n-----END X9-62 PRIVATE KEY-----";
  assert.deepEqual(current.redact.memorySecretMasks(text), [[0, 70]]);
  assert.equal(text.length, 70);
  assert.equal(maskMemoryText(text), "[REDACTED]");
});

test("text that is not a string is rejected as before", () => {
  const inputs = [null, undefined, 5, true, {}];
  for (const [name, surface] of Object.entries(surfaces)) {
    for (const input of inputs) {
      /** @param {Function} run */
      const outcome = run => {
        try {
          return { value: run(input) };
        } catch (error) {
          return { error: error?.constructor?.name };
        }
      };
      assert.deepEqual(outcome(surface(current)), outcome(surface(original)), `${name}(${String(input)})`);
    }
  }
});

test("a multi-line key collapsed onto one line is still masked", () => {
  const collapsed = block("RSA ").replace(/\s+/gu, " ").trim();
  for (const text of [collapsed, `Note ${collapsed} end`]) {
    const masked = maskMemoryText(text);
    assert.match(masked, /\[REDACTED\]/u);
    for (const line of body) assert.ok(!masked.includes(line), masked);
  }
});
