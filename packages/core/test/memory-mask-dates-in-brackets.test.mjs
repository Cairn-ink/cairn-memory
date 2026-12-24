import assert from "node:assert/strict";
import { test } from "node:test";
import { earlierMemoryTexts, maskedComparisonTexts, maskMemoryText, MEMORY_MASK_RULES, prepareMemoryText } from "../src/privacy/text.mjs";

const [{ mask: maskV1 }] = MEMORY_MASK_RULES;
const collapse = text => text.replace(/\s+/gu, " ").trim();
const plain = text => collapse(text.normalize("NFKC"));
const storedV1 = text => maskV1(collapse(maskV1(text.normalize("NFKC"))));

const dates = ["2026-12-24", "2026/12/24", "2026.12.24", "2026-1-5", "12/24/2026", "24.12.2026", "115/12/24", "115/1/5",
  "2026-12-24 15:00", "2026-12-24~2026-12-26", "2026-12-24 ~ 12-26", "2026/12/7-12/9", "2026-12-24 to 2026-12-26",
  "2026-12-24至2026-12-26", "2025/10-2026/3", "2026-12-24 更新", "2026-12-24, second draft", "2026-12-24 ~ 26", "1899-12-24",
  "2026-12-24 15:00-16:30", "2026-12-24 15:00+08:00", "2026-12-24 09:00–2026-12-25 17:00", "2026/12/24–2026/12/26", "2026-12-24/2026-12-26"];
const brackets = [["(", ")"], ["（", "）"]];
const phones = ["0912-345-678", "0912345678", "0912-345 678", "０９１２－３４５ ６７８", "(02) 2345-6789", "(02)2345 6789", "02-23456789",
  "(0912) 345 678", "+886 (2) 2345-6789", "+886 912 345 678", "886 912 345 678", "202-555-0143", "415555-0143", "(202) 555-0143",
  "2345-6789", "23456789", "5550143", "555-0143", "4111 1111 1111 1111", "4111-1111 1111 1111", "41111111 11111111", "06.12.34.56.78",
  "110105194912310021", "478-20-1187"];
// Version 1 keeps some numbers of seven or eight digits, which can be an amount.
const amountOrPhone = /^(?:23456789|5550143)$/u;

test("a date in brackets is stored as written", () => {
  for (const date of dates) for (const [open, close] of brackets) {
    for (const before of ["", "房租每月 19,500 元", "The rent is 19500 ", "下週三", "See you on Wednesday ", "3 ", "2026 Q4 ", "report"]) {
      for (const after of ["", "下午三點看牙醫", " at noon.", " 15:00", "、（2027-01-05）"]) {
        const text = before + open + date + close + after;
        assert.equal(prepareMemoryText(text), plain(text), text);
      }
    }
  }
  for (const text of ["下週三（2026-12-24）下午三點看牙醫", "See the dentist (2026-12-24).", "(2026/12/24) 2026-12-25", "((2026-12-24))"]) {
    assert.match(storedV1(text), /\[REDACTED\]/u, text);
    assert.equal(prepareMemoryText(text), plain(text));
  }
});

test("a phone, a card or an identity number next to a date in brackets is masked as a whole", () => {
  for (const date of dates) for (const phone of phones) for (const [open, close] of brackets) {
    const dated = plain(open + date + close);
    for (const [text, stored] of [
      [`${phone}${open}${date}${close}`, `[REDACTED]${dated}`],
      [`Call ${phone} ${open}${date}${close}.`, `Call [REDACTED] ${dated}.`],
      [`${open}${date}${close}${phone}`, `${dated}[REDACTED]`],
      [`${open}${date}${close} ${phone}`, `${dated} [REDACTED]`],
      [`${open}${date}${close} ${phone} ${open}${date}${close}`, `${dated} [REDACTED] ${dated}`],
    ]) {
      if (amountOrPhone.test(phone) && storedV1(text).includes(phone)) continue;
      assert.equal(prepareMemoryText(text), stored, text);
    }
  }
});

/** How many digits of the part of a text are still there after masking. */
function digitsShown(text, part, stored) {
  const whole = plain(text), start = whole.lastIndexOf(plain(part)), pieces = stored.split("[REDACTED]");
  assert.ok(start >= 0, text);
  let end = 0, shown = 0;
  for (const [index, piece] of pieces.entries()) {
    const at = index === 0 ? 0 : index === pieces.length - 1 ? whole.length - piece.length : whole.indexOf(piece, end);
    end = at + piece.length;
    assert.equal(whole.slice(at, end), piece, stored);
    shown += (whole.slice(Math.max(at, start), Math.max(start, Math.min(end, start + plain(part).length))).match(/\p{Nd}/gu) ?? []).length;
  }
  return shown;
}

test("a phone in the brackets of a date is masked", () => {
  for (const [text, stored] of [
    ["(2026-12-24 0912345678)", "(2026-12-24 [REDACTED])"],
    ["（1987-05-12，0912 345 678）", "(1987-05-12,[REDACTED])"],
    ["(2026-12-24 (02) 2345-6789)", "(2026-12-24 [REDACTED])"],
    ["(0912 345 678, 2026-12-24)", storedV1("(0912 345 678, 2026-12-24)")],
    // Its first digits are not the end of a range, a time or a time zone.
    ["Please call (2026-12-24 — 23 456 789).", "Please call (2026-12-24 — [REDACTED])."],
    ["診所電話（２０２６－１２－２４ — ０２ ２３４５ ６７８９）", "診所電話(2026-12-24 — [REDACTED])"],
    ["電話（2026-12-24~23 456 789）", "電話(2026-12-24~[REDACTED])"],
    ["電話（2026-12-24 15:00-0912 345 678）", "電話(2026-12-24 15:[REDACTED])"],
    ["(2026/12/7-12/9/23 456 789)", "[REDACTED]"],
    ["(2026-12-24 15:00.555-0143)", "(2026-12-24 15:[REDACTED])"],
    ["(4111-11-11-1111-11-11)", "[REDACTED]"],
    // The closing bracket of the date stays, also before an extension.
    ["Please call (2026-12-24 555-0143) ext. 5.", "Please call (2026-12-24 [REDACTED]) ext. 5."],
  ]) assert.equal(prepareMemoryText(text), stored, text);
  let kept = 0;
  const others = ["23 456 789", "02 2345 6789", "06 12 34 56 78", "+886-2-2345-6789", "555-0143 ext. 5"];
  for (const date of dates) for (const phone of [...phones, ...others]) {
    for (const join of ["", " ", ", ", "-", " - ", "–", " — ", "~", "～", "至", "到", " to ", "/", " / ", "+", ".", ": ", "、", " ("]) {
      const text = `電話（${date}${join}${phone}）。`;
      const shown = digitsShown(text, phone, prepareMemoryText(text));
      if (shown <= digitsShown(text, phone, storedV1(text))) continue;
      // Version 1 keeps an amount, or a decimal as in "16:30.41111111", also after a date without brackets.
      const bare = text.replace(/[（）]/gu, " ");
      assert.ok((amountOrPhone.test(phone) || join === ".") && shown <= digitsShown(bare, phone, storedV1(bare)), text);
      kept++;
    }
  }
  assert.ok(kept <= 10, `${kept} texts`);
});

test("digits in brackets that are no date are masked as before", () => {
  for (const text of ["(02) 2345-6789", "(0912) 345 678", "+886 (2) 2345-6789", "(202) 555-0143", "(2026) 555-0143", "(06.12.34.56.78)",
    "(1234-5678)", "(12345678)", "(2026-13-45)", "(2026-12-24-5678)", "(2026/12/245678)", "(2026-12-24 分機 42)", "Call (4501—5000)"]) {
    assert.match(prepareMemoryText(text), /\[REDACTED\]/u, text);
    assert.equal(prepareMemoryText(text), storedV1(text), text);
    assert.deepEqual(earlierMemoryTexts(text, prepareMemoryText(text)), [], text);
  }
});

test("eight digits without separators and a date before an extension are masked as before", () => {
  for (const text of [
    "Call (20250231) ext. 42.", "Call (20261224)", "電話（20261224）", "電話是（20261224 15:00 前）", "電話（20261224）分機 12",
    "台北辦公室電話（20261224 / 20261225）", "台北辦公室（20261224 / 20261225）分機 42", "Office +886 2 (20261224)", "Office (02) (20261224)",
    "Taipei +886.2 (20261224)", "Taipei office 011 886 2 (20261224)", "Support hotline (20261224 09:00-17:00)",
    "Call our customer service team (20261224 / 20261225)", "季報（20261224）.pdf", "SOP v2 (20261224–20261226)", "（２０２６１２２４）",
    "The desk (2026-12-24) ext. 12", "公司（2026-12-24）分機 12",
  ]) {
    assert.match(storedV1(text), /\[REDACTED\]/u, text);
    assert.equal(prepareMemoryText(text), storedV1(text), text);
  }
  // Next to a date with separators they stay masked, too.
  assert.equal(prepareMemoryText("電話（2026-12-24 / 20261225）"), "電話(2026-12-24 / [REDACTED])");
  assert.equal(prepareMemoryText("Call me on Thursday (2026-12-24)."), "Call me on Thursday (2026-12-24).");
});

test("what is stored is not changed by a second pass", () => {
  for (const date of dates) for (const phone of phones) for (const text of [`(${date}) ${phone}`, `${phone}(${date})`, `(${date} ${phone})`]) {
    const stored = prepareMemoryText(text);
    assert.equal(maskMemoryText(stored), stored, text);
  }
});

test("a message is compared with what each version stored for it", () => {
  for (const date of dates) {
    const text = `房租每月 19,500 元（${date}），電話 0912-345-678。`;
    const spellings = [text, ...maskedComparisonTexts(text)].map(plain);
    assert.ok(spellings.includes(storedV1(text)), text);
    assert.ok(spellings.includes(prepareMemoryText(text)), text);
    // The sentence can stand between others.
    const inside = maskedComparisonTexts(`Good morning! ${text}Thank you.`).map(plain);
    assert.ok(inside.includes(storedV1(text)) && inside.includes(prepareMemoryText(text)), text);
    assert.deepEqual([prepareMemoryText(text), ...earlierMemoryTexts(text, prepareMemoryText(text))], [...new Set([prepareMemoryText(text), storedV1(text)])]);
  }
});

test("a message is compared with each version when something else directly follows the date", () => {
  for (const text of ["(02) 2345-6789 ~ (2026-12-24) x021@example.com", "02-2345-6789 (2026-12-24) x021@example.com", "02-2345-6789 (2026-12-24 x021@example.com)"]) {
    const stored = prepareMemoryText(text);
    assert.notEqual(stored, storedV1(text));
    assert.deepEqual(earlierMemoryTexts(text, stored), [storedV1(text)]);
    const spellings = maskedComparisonTexts(text).map(plain);
    assert.ok(spellings.includes(stored) && spellings.includes(storedV1(text)), text);
  }
});

test("the second version does not use up the limit of comparison work", () => {
  // A message over the limit is withheld, so the smallest limit that suffices must not grow.
  const smallest = text => {
    let [low, high] = [0, 1 << 16];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (maskedComparisonTexts(text, undefined, middle) === null) low = middle + 1; else high = middle;
    }
    return low;
  };
  // Version 1 masks the same length in both. Only the first is a date.
  const [dated, other] = ["(2026-12-24 update)", "(2026-13-45 update)"].map(text => `The rent goes up ${text}. We met at noon.`);
  assert.equal(storedV1(dated), storedV1(other));
  assert.notEqual(prepareMemoryText(dated), prepareMemoryText(other));
  assert.equal(smallest(dated), smallest(other));
});

test("the time grows with the length of the text only", () => {
  const texts = length => ["(2026-12-24", "19500 (2026-12-24) ", "(2026-12-24 0912-345-678) ", "0912-345-678 ", "(2026-12-24" + " ".repeat(200),
    "(2026-12-24)" + " ".repeat(200) + "-", "(2026-12-24" + " - to".repeat(40), "(2026-12-24 15:00-", "a@example.com ", "a@example.com (2026-12-24) ", "("]
    .map(part => "(2026-12-24)" + part.repeat(length / part.length));
  const time = text => {
    let best = Infinity;
    for (let run = 0; run < 5; run++) {
      const start = process.hrtime.bigint();
      maskMemoryText(text);
      best = Math.min(best, Number(process.hrtime.bigint() - start) / 1e6);
    }
    return best;
  };
  const [short, long] = [texts(4_000), texts(32_000)];
  for (const [index, text] of long.entries()) {
    // Eight times the length. A quadratic step would take 64 times as long.
    const [before, after] = [time(short[index]), time(text)];
    assert.ok(after < 40 * Math.max(before, 1), `${text.slice(12, 40)}: ${before} ms, ${after} ms`);
  }
});
