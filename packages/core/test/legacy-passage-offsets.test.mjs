import assert from "node:assert/strict";
import { test } from "node:test";
import { sentencesOf } from "../src/privacy/legacy-passages.mjs";
import { normalizeForHash } from "../src/privacy/text.mjs";

test("sentence offsets select the original normalized UTF-16 slice", () => {
  let seed = 0x426ab395;
  function random(limit) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  }
  const parts = [
    "ＡＢ", "㍿", "𝟚", "．", "。", "！", "？", "!?」", ".next", "?”", "漢字", "🐈", "🧑‍🚀",
    "\n", "\r", "\r\n", "\u2028", "\u2029", "\t", "　", " ", "İ", "ΟΣ", "A\u0301", "ｶﾞ",
  ];
  for (let sample = 0; sample < 24_000; sample++) {
    const raw = Array.from({ length: random(48) }, () => parts[random(parts.length)]).join("");
    const nfkc = raw.split("．").map(part => part.normalize("NFKC")).join("．");
    const lowercase = nfkc.replaceAll("．", ".").toLowerCase();
    for (const contextual of [false, true]) {
      let previousEnd = 0;
      for (const { start, end, text } of sentencesOf(raw, contextual)) {
        const slice = nfkc.slice(start, end);
        assert.ok(Number.isInteger(start) && Number.isInteger(end) &&
          previousEnd <= start && start < end && end <= nfkc.length, JSON.stringify({ raw, start, end }));
        const lowercaseStart = nfkc.slice(0, start).toLowerCase().length;
        const normalized = contextual
          ? lowercase.slice(lowercaseStart, lowercaseStart + slice.toLowerCase().length).replace(/\s+/gu, " ").trim()
          : normalizeForHash(slice);
        assert.equal(normalized, text, JSON.stringify({ raw, start, end, contextual }));
        previousEnd = end;
      }
    }
  }
});
