import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { coreDigest } from "../src/privacy/fingerprint.mjs";
import { readTimePassageWithholding, sentencesOf } from "../src/privacy/legacy-passages.mjs";
import { cleanContent, maskedComparisonTexts, MEMORY_MASK_RULES, normalizeMemoryText } from "../src/privacy/text.mjs";
import { readTimeTextWithholding } from "../src/privacy/withholds.mjs";
import { predecessorFact } from "../src/service/writes.mjs";

const cap = 600;
const collapse = text => text.replace(/\s+/gu, " ").trim();
const units = text => collapse(cleanContent(text).normalize("NFKC")).length;

function baselinePasses(raw, mask) {
  const normalized = raw.normalize("NFKC");
  const first = mask(normalized);
  const collapsed = collapse(first);
  const second = collapsed === normalized ? first : mask(collapsed);
  return { normalized, first, collapsed, second };
}

// Baseline enumeration with a length filter at the individual run, independent of early termination.
function baselineSpellings(text, wholeSpellings) {
  const spellings = new Set();
  const masks = MEMORY_MASK_RULES.map(({ mask, triggers }) => {
    const masked = new Map();
    return input => {
      const cached = masked.get(input);
      if (cached !== undefined) return cached;
      if (!triggers.some(trigger => trigger.test(input))) return input;
      const result = mask(input);
      masked.set(input, result);
      return result;
    };
  });
  const cleaned = cleanContent(text);
  for (const mask of masks) {
    spellings.add(mask(text));
    const { normalized, first, collapsed, second } = baselinePasses(cleaned, mask);
    if (first !== normalized) spellings.add(first);
    if (first !== normalized || second !== collapsed) spellings.add(second);
  }
  spellings.delete(text);
  for (const spelling of spellings) wholeSpellings.add(spelling);
  const sentences = sentencesOf(text);
  if (!sentences?.length) return [...spellings];
  const source = text.split("．").map(part => part.normalize("NFKC")).join("．");
  const runs = new Set([text]);
  for (let first = 0; first < sentences.length; first++) {
    for (let last = first; last < sentences.length; last++) {
      const run = source.slice(sentences[first].start, sentences[last].end);
      if (units(run) > cap || runs.has(run)) continue;
      runs.add(run);
      const cleaned = cleanContent(run);
      for (const mask of masks) {
        const { normalized, first, collapsed, second } = baselinePasses(cleaned, mask);
        if (second !== run && (first !== normalized || second !== collapsed)) spellings.add(second);
      }
    }
  }
  spellings.delete(text);
  return [...spellings];
}

function seeded(seed) {
  return max => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * max);
  };
}

function assertSpellings(raw, label) {
  const actualWhole = new Set();
  const expectedWhole = new Set();
  const expected = baselineSpellings(raw, expectedWhole);
  const actual = maskedComparisonTexts(raw, actualWhole);
  assert.deepEqual(actualWhole, expectedWhole, label);
  assert.deepEqual(actual, expected, label);
}

test("candidate spellings stop at the normalized cap and whole-text spellings stay", () => {
  const cue = "My password is fixture42!";
  for (const length of [599, 600, 601]) {
    const memory = "ﬃ" + "a".repeat(length - cue.length - 4) + " " + cue;
    assert.equal(units(memory), length);
    const raw = "Start. " + memory + " Thanks.";
    const whole = new Set();
    const spellings = maskedComparisonTexts(raw, whole);
    assert.ok(whole.size > 0);
    assert.equal(spellings.includes(normalizeMemoryText(memory)), length <= cap);
    assertSpellings(raw, `normalized length ${length}`);
  }
});

test("5,000 seeded inputs agree with the original spellings restricted to eligible runs", () => {
  const random = seeded(0x40a1246f);
  const fragments = [
    "The shipment is ready", "Workshop 14 opens early", "My password is fixture42!", "Phone:\n23456789",
    "Ｃｏｎｔａｃｔ fixture＠example．net", "Order\nnumber is number is 23456789012", "“fixture@example.net”",
    "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----", "☎\t+1 (202) 555-0143",
    "password" + " ".repeat(130) + "=fixture", "電話：０９１２－３４５－６７８", "İΣ\0ﬃ💬",
    "Ordinary padding ".repeat(32).trimEnd(), "ﬃa".repeat(151),
  ];
  const separators = [". ", "\n", "！", "？\r\n", "．  ", "。", "! ”", "\u2028"];
  let maxEntries = 0;
  for (let i = 0; i < 5_000; i++) {
    const count = 1 + random(i % 10 === 0 ? 40 : 10);
    const raw = Array.from({ length: count }, () =>
      fragments[random(fragments.length)] + separators[random(separators.length)]).join("");
    const entries = sentencesOf(raw);
    maxEntries = Math.max(maxEntries, entries.length);
    const prefix = entries.length <= 40 ? raw : raw.split("．").map(part => part.normalize("NFKC")).join("．")
      .slice(0, entries[39].end);
    assert.ok(sentencesOf(prefix).length <= 40);
    assertSpellings(prefix, `sample ${i}`);
  }
  assert.ok(maxEntries >= 40);
});

test("2,048 seeded saved and forgotten cues are hidden with same-line and line-break neighbours", async () => {
  const random = seeded(0x24e10c52);
  const scope = { owner: "owner", namespace: null };
  const clock = { sha256Hex: text => createHash("sha256").update(text).digest("hex") };
  const loadKeys = async () => ({ fingerprintKey: null });
  const counts = [new Set(), new Set()];
  const lengths = new Set();
  for (let i = 0; i < 2_048; i++) {
    const gap = [" ", " ", "\n", "\r\n"][random(4)];
    const cue = [`My password is${gap}fixture${random(1000)}!`,
      `Phone:${gap}23456789!`, `Contact${gap}fixture＠example.net!`][i % 3];
    const length = i % 4 === 0 ? 600 : units(cue) + 4 + random(597 - units(cue));
    const memory = `ﬃ${"a".repeat(length - units(cue) - 4)} ${cue}`;
    const saved = normalizeMemoryText(memory);
    assert.equal(units(memory), length);
    assert.match(saved, /\[REDACTED\]/u);
    lengths.add(length);
    const { value } = await coreDigest(saved);
    const row = { id: "memory", createdAtMs: 1, text: saved, textHash: "sha256:" + value };
    const { fact } = await predecessorFact(scope, row, null, clock, "forget");
    assert.equal(fact.kind, "text");
    const separator = i % 2 === 0 ? " " : "\n";
    const before = random(4);
    const after = random(4);
    counts[i % 2].add(`${before}:${after}`);
    const neighbours = count => Array.from({ length: count }, () => "Review the workshop notes.");
    const raw = [...neighbours(before), memory, ...neighbours(after)].join(separator);
    const readPassage = readTimePassageWithholding(scope, [fact]);
    const readText = await readTimeTextWithholding(scope, [fact], loadKeys, false);
    assert.deepEqual([readPassage(raw), await readText([raw])], [true, true], `sample ${i}`);
  }
  assert.ok(lengths.has(cap));
  assert.deepEqual(counts.map(count => count.size), [16, 16]);
});
