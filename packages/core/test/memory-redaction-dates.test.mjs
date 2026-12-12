import assert from "node:assert/strict";
import { test } from "node:test";
import { maskMemoryText, normalizeMemoryText } from "../src/privacy/text.mjs";
import { contacts, negatives, secrets, shortRuns } from "./helpers/memory-redaction-corpus.mjs";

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

const dates = [
  "2026/12/7", "2026/1/25", "2026-12-7", "2026.12.7", "1990-5-12",
  "12/7/2026", "7/12/2026", "12-07-2026", "25.12.2026", "31-1-1900",
  "2026/12/7 9:30", "2026-12-7 09:30-10:30", "2026/12/7 14:30-16:00", "2026-12-7T09:30",
  "12/7/2026 9:30", "2026/12/7-12/9", "2026/12/07-12/09", "2026/12/7-9",
  "2026/12/7 - 2026/12/9", "2026-12-7 - 2026-12-9", "12/7-12/9/2026",
  "2025/10-2026/3", "2025/10 - 2026/03", "2025-10 - 2026-03",
  "12/10-12/15", "12/07-12/09", "2019-2022", "2019–2022", "FY2025-2026",
  "115/12/07", "民國 115/12/07", "1/12/7", "199/12/31",
  "2026/12/7,2026/12/8", "2026/12/07,2026/12/08", "2026/12/7、12/9",
  "2026/12/7 2026/12/8 2026/12/9", "2026/12/7(一)", "2026/12/7（一）",
  "２０２６／１２／７", "１２－７－２０２６", "２０２６．１２．７ ９：３０",
  "２０２６／１２／７～２０２６／１２／９", "１１５／１２／０７", "ＦＹ２０２５－２０２６",
  "2026-13-32", "2026-13-45", "2026/13/07", "2026/12/32", "1899/01/01", "2026-12-02T19:05:30.123456789+08:00",
  ...["-", "–", "—", "~", "～", "〜", "至", "到", "to"].flatMap(separator =>
    [`2026/12/7${separator}2026/12/9`, `2026/12/7 ${separator} 2026/12/9`]),
];

for (const date of new Set(dates)) {
  test(`keeps ${date}`, () => {
    checkMask(date, date);
    checkMask(`會議 ${date} 下午`, `會議 ${date} 下午`);
    checkMask(`${date}; 202-555-0143 ${date}`, `${date}; [REDACTED] ${date}`);
  });
}

const cases = [
  ["2026/12/7 0912-345-678", "2026/12/7 [REDACTED]"],
  ["2026/12/7 電話 0912-345-678", "2026/12/7 電話 [REDACTED]"],
  ["0912-345-678 2026/12/7", "[REDACTED] 2026/12/7"],
  ["2026/12/7,0912-345-678", "2026/12/7,[REDACTED]"],
  ["12/10-12/15 0912-345-678", "12/10-12/15 [REDACTED]"],
  ["2019-2022 ext. 42", "[REDACTED]"],
  ["2019-2022 分機 42", "[REDACTED]"],
  ...["02 2019-2022", "(02) 2019-2022", "02-2019-2022", "+886 2 2019-2022",
    "2026/13/7", "2026-0-12", "123-45-67", "115-12-07", "200/12/07",
    "2022-2019", "2022–2019", "2022 to 2019"].map(text => [text, "[REDACTED]"]),
  ...["電話 ", "電話：", "手機是 ", "tel ", "Tel: ", "phone number is ", "call ", "fax ",
    "telephone no. ", "mobile #", "cell ", "whatsapp ", "市話 ", "傳真 ", "分機 ", "來電 ", "撥打 ",
    "call me at ", "contact: ", "dial ", "my number is ", "聯絡 ", "連絡 ", "我的號碼是 "]
    .map(prefix => [`${prefix}2019-2022`, `${prefix}[REDACTED]`]),
];

for (const [text, expected] of cases) {
  test(`masks the phone-shaped run in ${text}`, () => checkMask(text, expected));
}

test("date scans scale with long digit and separator runs", () => {
  for (const pattern of ["1/", "2026/12/7-", "1-1/1 "]) {
    checkMask(pattern.repeat(20).trimEnd(), pattern.endsWith(" ") ? "[REDACTED]" : "[REDACTED]" + pattern.at(-1));
    const timings = [24_000, 96_000].map(length => {
      const text = pattern.repeat(Math.ceil(length / pattern.length)).slice(0, length);
      const start = performance.now();
      const masked = maskMemoryText(text);
      assert.equal(maskMemoryText(masked), masked);
      return performance.now() - start;
    });
    assert.ok(timings[1] < Math.max(250, timings[0] * 8), `${pattern} took ${timings[0]} then ${timings[1]}ms`);
  }
});

const rangeCases = [
  ...["09/2019 - 06/2022", "9/2019-6/2022", "2019.09-2022.06", "2025/2026",
    "2026.12.07-12.09", "2026-12-07 - 12-09", "有空的日期是 12/10 12/11 12/12",
    "mobile developer at Acme 2019-2022", "電話工程師 2019-2022 在台北",
    "預算 12000000 元", "Date 20261202", "訂單號碼是 12345678"].map(text => [text, text]),
  ["請在 12/10 0912-345-678 聯絡小禾", "請在 12/10 [REDACTED] 聯絡小禾"],
  ["12/10 +1-202-555-0143", "12/10 [REDACTED]"],
  ["12/10 2026/12/7", "12/10 2026/12/7"],
  ["2026-12-07 - 12-09 0912-345-678", "2026-12-07 - 12-09 [REDACTED]"],
  ["2026/12/7 - 22 12 34 56", "2026/12/7 - [REDACTED]"],
  ["電話號碼 2019-2022", "電話號碼 [REDACTED]"],
  ["Tel. 2019-2022", "Tel. [REDACTED]"],
  ["phone_number: 2019-2022", "phone_number: [REDACTED]"],
  ["Tel. 2025/2026", "Tel. [REDACTED]"],
  ["(02) 2025/2026", "[REDACTED]"],
  ["2026/2025", "[REDACTED]"],
  ["01234-567 2019-2022", "[REDACTED] 2019-2022"],
  ...["02/12 34 56 78", "02/123.45.67", "(02) 2345-6789 (02) 2019-2022", "0086 111 2022-2099",
    "2026/12/7-12345", "2026/12/7 ext. 42", "2026/1/39", "123-456 2019-2022"]
    .map(text => [text, "[REDACTED]"]),
];

for (const [text, expected] of rangeCases) {
  test(`checks both masking paths for ${JSON.stringify(text)}`, () => checkNormalized(text, expected));
}

test("compares both masking paths on the existing redaction corpus", () => {
  for (const [text, expected] of [...contacts, ...secrets]) checkNormalized(text, collapse(expected.normalize("NFKC")));
  for (const text of negatives) {
    checkNormalized(text, text);
    checkNormalized(`${text}; 202-555-0143 ${text}`, `${text}; [REDACTED] ${text}`);
  }
  for (const text of shortRuns) checkNormalized(text, text);
});

const bareDayRanges = [
  ...[
    "2026/12/7-9 10:00",
    "研討會 2026/12/7-9 10:00 開始",
    "2026/12/07-09 14:00-17:00 台北世貿",
    "2026/12/7-9 3F 會議室",
    "展期 2026/12/7-9 3 天",
    "活動日期 2026/12/7-9\n10:00 報到",
    "2026-12-7-9 10:00",
    "2026/12/7-9 12 34",
    "2026/12/7-22 12 34:00",
  ].map(text => [text, text]),
  ["2026/12/7-22 12 34 56", "[REDACTED]"],
  ["2026/12/7 - 22\t12\t34\t56", "2026/12/7 - [REDACTED]"],
];

for (const [text, expected] of bareDayRanges) {
  test(`checks bare-day range for ${JSON.stringify(text)}`, () => checkMask(text, expected));
}
