import assert from "node:assert/strict";
import { test } from "node:test";
import { maskMemoryText, normalizeMemoryText } from "../src/privacy/text.mjs";

const collapse = text => text.replace(/\s+/gu, " ").trim();

function checkNormalized(text, expected) {
  const masked = maskMemoryText(text.normalize("NFKC"));
  assert.equal(collapse(masked), expected);
  assert.equal(maskMemoryText(masked), masked);
  assert.equal(normalizeMemoryText(text), expected);
  assert.equal(normalizeMemoryText(expected), expected);
  assert.equal(maskMemoryText(collapse(text.normalize("NFKC"))), expected);
}

function checkMask(text, expected) {
  assert.equal(maskMemoryText(text), expected);
  assert.equal(maskMemoryText(expected), expected);
  checkNormalized(text, collapse(expected.normalize("NFKC")));
}

const cases = [
  ...["Uses 1Password as a password manager", "The password reset flow sends an email",
    "password hashing uses bcrypt with cost 12", "forgot password page needs a redesign",
    "The password field, then the submit button", "password-reset emails", "密碼 管理器 用 1Password",
    "password sunshine", "password manager.", "password well-known", "password someone's manager",
    "password re-use is not allowed", "password-based login", "password —", 'password "a—b!"',
    'password "two words"'].map(text => [text, text]),
  ["password 8", "password [REDACTED]"],
  ["密碼 #", "密碼 [REDACTED]"],
  ['password "x2"', "password [REDACTED]"],
  ["password malachite!72", "password [REDACTED]"],
  ["passwd hunter2", "passwd [REDACTED]"],
  ["密碼 hunter2secret", "密碼 [REDACTED]"],
  ["口令 abc123", "口令 [REDACTED]"],
  ["pwd pine!cone", "pwd [REDACTED]"],
  ["pwd pine,cone.", "pwd [REDACTED]."],
  ["password hunter's2", "password [REDACTED]"],
  ["password: sunshine", "password: [REDACTED]"],
  ["passwd=sunshine", "passwd=[REDACTED]"],
  ["密碼： sunshine", "密碼： [REDACTED]"],
];

for (const [text, expected] of cases) {
  test(text, () => checkMask(text, expected));
}

const wordBoundaries = [
  ["password Summer2024!", "password [REDACTED]"],
  ["password Summer2024?", "password [REDACTED]"],
  ["password sunshine!", "password sunshine!"],
  ["password prompt?", "password prompt?"],
  ["(password Summer2024)", "(password [REDACTED])"],
  ["password pine,cone", "password [REDACTED]"],
  ["密碼 漢abc2", "密碼 [REDACTED]"],
  ...[".", ",", ";", ":", "]", "}"].map(mark =>
    [`password Summer2024${mark}`, `password [REDACTED]${mark}`]),
  ...[",", ";", ":", "!", "?", ")"].map(mark =>
    [`密碼 hunter2secret${mark}請記得`,
      `密碼 [REDACTED]${mark === "!" || mark === "?" ? "" : mark}請記得`]),
];

for (const [text, expected] of wordBoundaries) {
  test(`checks both masking paths for ${JSON.stringify(text)}`, () => checkNormalized(text, expected));
}

for (const cue of ["密碼 ", "password "]) {
  for (const tail of ["", "，請記得"]) {
    const text = cue + "”hunter2secret”" + tail;
    test(`checks fallback quote for ${JSON.stringify(text)}`, () =>
      checkMask(text, cue + "[REDACTED]" + tail));
  }
}

for (const text of ["password ”sunshine”", "password ”sunshine!'"]) {
  test(`checks fallback quote for ${JSON.stringify(text)}`, () => checkMask(text, text));
}
