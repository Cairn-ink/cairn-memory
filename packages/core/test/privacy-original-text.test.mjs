import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanContent, displayText, originalTextOf, prepareCaptureText, redactCore } from "../src/index.mjs";

const converted = text => redactCore(cleanContent(text).normalize("NFKC"));

for (const [name, raw, content] of [
  ["a superscript", "這間 20 m²，一共 10² 盒", "這間 20 m2,一共 102 盒"],
  ["circled numbers", "① 先買票\n② 再訂房", "1 先買票\n2 再訂房"],
  ["a fraction", "加 ½ 杯水", "加 1⁄2 杯水"],
  ["full-width punctuation", "可以嗎？好，就這樣！（週五）", "可以嗎?好,就這樣!(週五)"],
  ["full-width spaces", "　第一段　第二段", " 第一段 第二段"],
  ["full-width letters and numbers", "ＡＢＣ　１２３", "ABC 123"],
  ["half-width katakana with a sound mark", "ｶﾞｲﾄﾞ", "ガイド"],
]) test(`${name}: the stored text is converted and the text as written comes back unchanged`, () => {
  assert.deepEqual(prepareCaptureText(raw), { content, original: raw });
  assert.equal(displayText(content, raw), raw);
});

test("text that needs no conversion has no second copy", () => {
  for (const raw of ["plain text, nothing special.", "沒有標點的中文", "", "line one\r\nline two\n"]) {
    assert.deepEqual(prepareCaptureText(raw), { content: raw });
  }
});

test("text that cannot be stored is cleaned in both forms", () => {
  assert.deepEqual(prepareCaptureText("一\0二\uD800，"), { content: "一二\uFFFD,", original: "一二\uFFFD，" });
  // Cleaning is the only change here, so there is nothing else to keep.
  assert.deepEqual(prepareCaptureText("a\0b"), { content: "ab" });
});

const token = `sk-${"a1B2c3D4".repeat(4)}`;
const wide = text => text.replace(/[!-~]/gu, character => String.fromCodePoint(character.codePointAt(0) + 0xfee0));

test("a secret in either form leaves only the masked or converted text", () => {
  for (const raw of [`金鑰是 ${token}，不要外傳`, `金鑰是 ${wide(token)}，不要外傳`, `${wide("password=hunter2hunter2")}，記得改`]) {
    const { content, ...rest } = prepareCaptureText(raw);
    assert.ok(content.includes("[REDACTED]"), content);
    assert.deepEqual(rest, {});
    assert.equal(originalTextOf(raw, content), undefined);
  }
  // Conversion joins the number to the token and hides it from the masking rule. The text as written shows it.
  const joined = `①${token}`;
  assert.deepEqual(prepareCaptureText(joined), { content: `1${token}` });
});

test("the text as written is kept only beside its own converted form", () => {
  assert.equal(originalTextOf("好，走吧", "好,走吧"), "好，走吧");
  for (const content of ["好,走", "好,走吧 ", "另一句", "", "好，走吧"]) assert.equal(originalTextOf("好，走吧", content), undefined, content);
  // A caller can store text by weaker masking rules than the shared ones.
  assert.equal(originalTextOf(`鑰匙，${token}`, `鑰匙,${token}`), undefined);
});

test("what is shown follows the stored text", () => {
  for (const original of [null, undefined, "", 7, "另一句，不同", "好，走吧 "]) assert.equal(displayText("好,走吧", original), "好,走吧");
  assert.equal(displayText("", ""), "");
  const mask = text => text.replace("1234", "[REDACTED]");
  assert.equal(displayText("好,走吧", "好，走吧", mask), "好，走吧");
  // The rule recognizes only the converted form, so the text as written stays hidden.
  assert.equal(displayText("密碼,1234", "密碼，１２３４", mask), "密碼,[REDACTED]");
  assert.equal(displayText("(1234)", "（1234）", mask), "([REDACTED])");
});

test("random text: the stored text does not depend on the second copy", () => {
  const parts = ["，", "。", "？", "①", "²", "½", "ｶﾞ", "ﾞ", "　", " ", "\r\n", "\n", "e", "\u0301", "\uD800", "\uDC00", "\0", "Ａ", "1", "漢", "ᄒ", "ᅡ", "ᆫ",
    "😀", token, wide(token), "password=", "hunter2hunter2", "[REDACTED]", "ﬁ", "\u00a8", "\ufdfa"];
  let seed = 7, kept = 0;
  const next = size => (seed = (seed * 48271) % 2147483647) % size;
  for (let round = 0; round < 3000; round++) {
    const raw = Array.from({ length: next(12) }, () => parts[next(parts.length)]).join("");
    const { content, original, ...rest } = prepareCaptureText(raw);
    assert.deepEqual(rest, {});
    assert.equal(content, converted(raw));
    assert.equal(displayText(content, original), original ?? content);
    if (original === undefined) continue;
    kept++;
    assert.equal(original, cleanContent(raw));
    assert.equal(original.normalize("NFKC"), content);
    for (const text of [original, content]) assert.equal(redactCore(text), text);
  }
  assert.ok(kept > 1000, String(kept));
});
