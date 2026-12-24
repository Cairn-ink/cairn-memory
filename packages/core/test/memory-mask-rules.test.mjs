import assert from "node:assert/strict";
import { test } from "node:test";
import { sentencesOf } from "../src/privacy/legacy-passages.mjs";
import * as privacy from "../src/privacy/text.mjs";
import { contacts, negatives, secrets, shortRuns } from "./helpers/memory-redaction-corpus.mjs";

const { cleanContent, MEMORY_MASK_RULES, maskedComparisonTexts, mayMaskMemoryText, maskMemoryText } = privacy;
const corpus = [
  ...contacts,
  ...secrets,
  ...[...negatives, ...shortRuns].flatMap(text => [
    [text, text],
    [`${text}; 202-555-0143 ${text}`, `${text}; [REDACTED] ${text}`],
  ]),
];

const goldenInputs = [
  ...contacts.slice(0, 3).map(([text]) => text),
  ...secrets.slice(0, 2).map(([text]) => text),
  "ｓａｍ＠ｅｘａｍｐｌｅ．ｃｏｍ",
  "Call 0912\n555\n018",
  'Fixture {"refresh_token":"example"} stays.',
  "The password is example!72.",
  "Endpoint demo://account:example!72@example.net/reports.",
  "Archive 2026-08-14 and invoice 4521-8834-1190.",
];

const goldens = [[1, [
  "Contact: [REDACTED].",
  "Contact: [REDACTED].",
  "Contact: [REDACTED].",
  "Credential [REDACTED] remains.",
  "Credential [REDACTED] remains.",
  "[REDACTED]",
  "Call [REDACTED]",
  'Fixture {"refresh_token":"[REDACTED]"} stays.',
  "The password is [REDACTED].",
  "Endpoint demo://[REDACTED]@example.net/reports.",
  "Archive 2026-08-14 and invoice 4521-8834-1190.",
]], [2, [
  "Contact: [REDACTED].",
  "Contact: [REDACTED].",
  "Contact: [REDACTED].",
  "Credential [REDACTED] remains.",
  "Credential [REDACTED] remains.",
  "[REDACTED]",
  "Call [REDACTED]",
  'Fixture {"refresh_token":"[REDACTED]"} stays.',
  "The password is [REDACTED].",
  "Endpoint demo://[REDACTED]@example.net/reports.",
  "Archive 2026-08-14 and invoice 4521-8834-1190.",
]]];

function ungatedSpellings(raw) {
  const normalized = cleanContent(raw).normalize("NFKC");
  const spellings = new Set();
  for (const { mask } of MEMORY_MASK_RULES) {
    spellings.add(mask(raw));
    const first = mask(normalized);
    const collapsed = first.replace(/\s+/gu, " ").trim();
    const saved = mask(collapsed);
    if (first !== normalized) spellings.add(first);
    if (first !== normalized || saved !== collapsed) spellings.add(saved);
  }
  const source = raw.split("．").map(part => part.normalize("NFKC")).join("．");
  const sentences = sentencesOf(raw) ?? [];
  for (let first = 0; first < sentences.length; first++) {
    for (const { end } of sentences.slice(first)) {
      const run = source.slice(sentences[first].start, end);
      if (run === raw) continue;
      const normalized = cleanContent(run).normalize("NFKC");
      for (const { mask } of MEMORY_MASK_RULES) {
        const masked = mask(normalized);
        const collapsed = masked.replace(/\s+/gu, " ").trim();
        const saved = mask(collapsed);
        if (saved !== run && (masked !== normalized || saved !== collapsed)) spellings.add(saved);
      }
    }
  }
  spellings.delete(raw);
  return [...spellings];
}

test("each frozen masking version matches its golden bytes", () => {
  assert.ok(Object.isFrozen(MEMORY_MASK_RULES));
  assert.deepEqual(MEMORY_MASK_RULES.map(rule => rule.version), goldens.map(([version]) => version));
  for (const [index, rule] of MEMORY_MASK_RULES.entries()) {
    assert.ok(Object.isFrozen(rule) && Object.isFrozen(rule.triggers));
    const actual = goldenInputs.map(text => Buffer.from(rule.mask(text)));
    assert.deepEqual(actual, goldens[index][1].map(text => Buffer.from(text)));
  }
  const newest = goldens.at(-1)[1];
  assert.deepEqual(goldenInputs.map(text => Buffer.from(maskMemoryText(text))), newest.map(text => Buffer.from(text)));
});

test("comparison spellings keep version order and omit original and duplicate text", () => {
  for (const [raw] of corpus) {
    assert.deepEqual(maskedComparisonTexts(raw), ungatedSpellings(raw), raw);
  }
});

test("the prefilter admits every corpus and golden input changed by the plain mask", () => {
  for (const raw of [...corpus.map(([text]) => text), ...goldenInputs]) {
    if (MEMORY_MASK_RULES.some(({ mask }) => mask(raw) !== raw)) {
      assert.equal(mayMaskMemoryText(raw), true, raw);
    }
  }
  assert.equal(mayMaskMemoryText("The kiln is warm."), false);
});

test("the prefilter preserves all ungated spellings on seeded random text", () => {
  let seed = 0x6e624eb7;
  function random(limit) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  }
  const alphabet = Array.from("abcXYZ 0123456789０١-+_．.!\r\n\t:/=＠@[]\"'密碼🐈");
  const fragments = ["password is ", "Bearer ", "TOKEN=", "ghp_", "crn_pat_", "demo://", "@", "-----BEGIN "];
  let negativesChecked = 0;
  for (let sample = 0; sample < 100_000; sample++) {
    let raw = sample % 4 === 0 ? fragments[random(fragments.length)] : "";
    const length = random(96);
    for (let index = 0; index < length; index++) {
      raw += sample % 8 === 1 ? String.fromCodePoint(random(0x110000)) : alphabet[random(alphabet.length)];
    }
    if (!mayMaskMemoryText(raw)) {
      assert.ok(MEMORY_MASK_RULES.every(({ mask }) => mask(raw) === raw), raw);
      negativesChecked++;
    }
    assert.deepEqual(maskedComparisonTexts(raw), ungatedSpellings(raw), raw);
  }
  assert.ok(negativesChecked > 10_000);
});
