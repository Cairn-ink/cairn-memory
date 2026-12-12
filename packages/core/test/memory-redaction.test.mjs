import assert from "node:assert/strict";
import { test } from "node:test";
import { maskMemoryText } from "../src/index.mjs";
import { contacts, negatives, shortRuns, secrets } from "./helpers/memory-redaction-corpus.mjs";

function checkMask(text, expected) {
  assert.equal(maskMemoryText(text), expected);
  assert.equal(maskMemoryText(expected), expected);
}

for (const [text, expected] of [...contacts, ...secrets]) {
  test(`masks ${JSON.stringify(text)} by shape`, () => checkMask(text, expected));
}

for (const text of negatives) {
  test(`preserves ${text} alone and beside a phone`, () => {
    checkMask(text, text);
    checkMask(`${text}; 202-555-0143 ${text}`, `${text}; [REDACTED] ${text}`);
  });
}

for (const text of shortRuns) {
  test(`preserves short bare run ${text}`, () => checkMask(text, text));
}

const caseyEmail = "casey.taylor@example.com";
test("contact scans scale with input length past 20,000 characters", () => {
  const input = length => {
    const local = "a".repeat(length) + "@[";
    const reference = "a".repeat(length) + "z";
    const quotes = '\\"'.repeat(length);
    const digits = "0".repeat(length) + " 1 ".repeat(length / 2).trimEnd();
    return [`${local}; ${reference}; ${quotes}; ${digits}; ${caseyEmail}`,
      `${local}; ${reference}; ${quotes}; [REDACTED]; [REDACTED]`];
  };
  checkMask(...input(100));
  const timings = [24_000, 96_000].map(length => {
    const [text, expected] = input(length);
    const start = performance.now();
    checkMask(text, expected);
    return performance.now() - start;
  });
  assert.ok(timings[1] < Math.max(250, timings[0] * 8), `contact scan took ${timings[0]} then ${timings[1]}ms`);
});
