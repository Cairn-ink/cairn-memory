import assert from "node:assert/strict";
import { test } from "node:test";
import { maskMemoryText, normalizeMemoryText } from "../src/privacy/text.mjs";
import { secrets } from "./helpers/memory-redaction-corpus.mjs";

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
  const masked = maskMemoryText(text);
  assert.equal(masked, expected);
  assert.equal(maskMemoryText(masked), masked);
  checkNormalized(text, collapse(expected.normalize("NFKC")));
}

const cases = [
  ["password is hunter2secret", "password is [REDACTED]"],
  ["The password is hunter2secret.", "The password is [REDACTED]."],
  ["my Gmail password was hunter2secret", "my Gmail password was [REDACTED]"],
  ["password for the wifi is hunter2secret", "password for the wifi is [REDACTED]"],
  ["passwd to the new test wifi router was hunter2secret", "passwd to the new test wifi router was [REDACTED]"],
  ["pwd of the router is hunter2secret", "pwd of the router is [REDACTED]"],
  ["password on the router is hunter2secret", "password on the router is [REDACTED]"],
  ["password is: hunter2secret", "password is: [REDACTED]"],
  ["password is: sunshine", "password is: [REDACTED]"],
  ["密碼是：sunshine", "密碼是：[REDACTED]"],
  ["password is: 8", "password is: [REDACTED]"],
  ['password is "two words2"', "password is [REDACTED]"],
  ["密碼是 hunter2secret", "密碼是 [REDACTED]"],
  ["密碼是hunter2secret，請記得", "密碼是[REDACTED]，請記得"],
  ["wifi 密碼為 hunter2secret", "wifi 密碼為 [REDACTED]"],
  ["密碼改成 hunter2secret", "密碼改成 [REDACTED]"],
  ["密碼是「hunter2secret」", "密碼是[REDACTED]"],
  ...["改為", "設成", "設為", "換成"].map(verb =>
    [`口令 ${verb}：hunter2secret`, `口令 ${verb}：[REDACTED]`]),
  ["password is correct-horse-9", "password is [REDACTED]"],
  ["password is pine!cone for the router", "password is [REDACTED] for the router"],
  ["password is pine;cone for the router", "password is [REDACTED] for the router"],
  ["password is pine,cone for the router", "password is [REDACTED] for the router"],
  ["password is hunter's2 for the router", "password is [REDACTED] for the router"],
  ...["password is sunshine", "My password is sunshine, do not tell", "password is required",
    "password is required for login", "The password is required.", "password is stored in the vault",
    "password is not shared", "password is well-known to everyone", "password is someone's to manage",
    "password is single-use", "password isn't shared", "password is 8 characters long",
    'password is "two words"', 'password is "well-known!"', 'password is "x2"',
    "密碼是「必填欄位。」", "密碼是必填", "密碼是必填欄位", "密碼是 8 碼以上"].map(text => [text, text]),
];

for (const [text, expected] of cases) {
  test(text, () => checkMask(text, expected));
}

test("keeps the existing secret corpus outputs", () => {
  for (const [text, expected] of secrets) checkMask(text, expected);
});

test("password sentence scans scale with repeated cues", () => {
  const timings = [24_000, 96_000].map(length => {
    const text = "password for ".repeat(Math.ceil(length / 13)).slice(0, length);
    const start = performance.now();
    const masked = maskMemoryText(text);
    assert.equal(maskMemoryText(masked), masked);
    return performance.now() - start;
  });
  assert.ok(timings[1] < Math.max(250, timings[0] * 8), `password scan took ${timings[0]} then ${timings[1]}ms`);
});

const sentenceBoundaries = [
  ["密碼是必填，不能空白", "密碼是必填,不能空白"],
  ["新版登入頁的密碼是必填欄位，送出前會檢查", "新版登入頁的密碼是必填欄位,送出前會檢查"],
  ["密碼是hunter2secret，請記得", "密碼是[REDACTED],請記得"],
  ["wifi 密碼為 hunter2secret，之後每季更換，也要通知小禾",
    "wifi 密碼為 [REDACTED],之後每季更換,也要通知小禾"],
  ["密碼是必填（不能空白）", "密碼是必填(不能空白)"],
  ["密碼是8碼以上", "密碼是8碼以上"],
  ["密碼改成每90天更換一次", "密碼改成每90天更換一次"],
  ["(password is required)", "(password is required)"],
  ["The password is hunter2secret.", "The password is [REDACTED]."],
  ["密碼是 hunter2secret，備用密碼是 backup9key", "密碼是 [REDACTED],備用密碼是 [REDACTED]"],
  ["password is oak2", "password is [REDACTED]"],
  ["password is fir42", "password is [REDACTED]"],
  ["password for the new test wifi backup router is hunter2secret",
    "password for the new test wifi backup router is hunter2secret"],
  ...["「」", "『』", "“”", "‘’", "``"].map(([open, close]) =>
    [`password is ${open}two words2${close}`, "password is [REDACTED]"]),
  ...["漢", "あ", "カ", "한", "、"].map(start => [`密碼是${start}abc2`, `密碼是${start}abc2`]),
];

for (const [text, expected] of sentenceBoundaries) {
  test(`checks both masking paths for ${JSON.stringify(text)}`, () => checkNormalized(text, expected));
}

const fallbackQuoteSentences = [
  ["密碼是", "”hunter2secret”"],
  ["wifi密碼是", "”abc12345”"],
  ["密碼改成", "”abc123”"],
  ["The wifi password is ", "“hunter2secret"],
  ["password is ", "`hunter2secret"],
  ["密碼是", "『hunter2secret"],
  ["password is ", "”hunter2secret'"],
];

for (const [cue, value] of fallbackQuoteSentences) {
  for (const tail of ["", "，請記得"]) {
    const text = cue + value + tail;
    test(`checks fallback quote for ${JSON.stringify(text)}`, () =>
      checkMask(text, cue + "[REDACTED]" + tail));
  }
}

for (const text of ["密碼是”必填”", "password is “required”", "密碼是”漢abc2”", "password is ”sunshine!'"]) {
  test(`checks fallback quote for ${JSON.stringify(text)}`, () => checkMask(text, text));
}

for (const pattern of ["密碼是", "密碼是a1"]) {
  test(`both masking paths scale for ${pattern}`, () => {
    const inputs = [20_000, 80_000].map(length =>
      pattern.repeat(Math.ceil(length / pattern.length)).slice(0, length));
    for (const mask of [normalizeMemoryText, maskMemoryText]) {
      const timings = inputs.map(text => {
        const start = performance.now();
        assert.equal(mask(text), text);
        return performance.now() - start;
      });
      assert.ok(timings[1] < Math.max(250, timings[0] * 8),
        `${mask.name} on ${pattern} took ${timings[0]} then ${timings[1]}ms`);
      for (const text of inputs) assert.equal(mask(mask(text)), text);
    }
  });
}
