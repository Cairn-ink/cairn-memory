import assert from "node:assert/strict";
import { test } from "node:test";
import { maskMemoryText, normalizeMemoryText } from "../src/privacy/text.mjs";

// Each row pairs a literal with English and Chinese contact examples.
const groups = [
  ["ranges", [
    ["2014-2016", "Phone: 2014-2016", "Phone: [REDACTED]", "電話 2014-2016", "電話 [REDACTED]"],
    ["1791–1804", "Call 1791–1804", "Call [REDACTED]", "市話 1791–1804", "市話 [REDACTED]"],
    ["(4501—5000)", "Call (4501—5000)", "Call [REDACTED]", "電話 (4501—5000)", "電話 [REDACTED]"],
    ["1000 - 2099", "Dial +1000 - 2099", "Dial [REDACTED]", "市話 (02) 1000 - 2099", "市話 [REDACTED]"],
    ["3800−4000", "Call 3800−4000", "Call [REDACTED]", "電話 3800−4000", "電話 [REDACTED]"],
    ["4501 ~ 5000", "Dial +4501 ~ 5000", "Dial [REDACTED]", "電話 (02) 4501 ~ 5000", "電話 [REDACTED]"],
    ["(4501～5000)", "Call (4501～5000)", "Call [REDACTED]", "電話 (4501～5000)", "電話 [REDACTED]"],
    ["4501 至 5000", "Call 4501 至 5000", "Call [REDACTED]", "電話 4501 至 5000", "電話 [REDACTED]"],
    ["4501到5000", "Call 4501到5000", "Call [REDACTED]", "電話 4501到5000", "電話 [REDACTED]"],
    ["4501 to 5000", "Dial +4501 to 5000", "Dial [REDACTED]", "電話 (02) 4501 to 5000", "電話 [REDACTED]"],
    ["104.5–106.5", "Phone: 104.5–106.5", "Phone: [REDACTED]", "電話 104.5–106.5", "電話 [REDACTED]"],
  ]],
  ["decimals", [
    ["12345678.90", "Call 12345678.90", "Call [REDACTED]", "電話 +12345678.90", "電話 [REDACTED]"],
    ["1234.56789", "Dial +1234.56789", "Dial [REDACTED]", "電話 1234.56789", "電話 [REDACTED]"],
    ["(0.00000002)", "Call (0.00000002)", "Call [REDACTED]", "電話 (02) 0.00000002", "電話 [REDACTED]"],
    ["2/5000 (0.002)", "Call 2/5000 (0.002)", "Call [REDACTED]", "電話 2/5000 (0.002)", "電話 [REDACTED]"],
  ]],
  ["numbers followed by letters", [
    ["15 5000 2-in-1", "Call 15 5000 2-in-1", "Call [REDACTED]-in-1", "電話 15 5000 2-in-1", "電話 [REDACTED]-in-1"],
    ["2-in-1", "Dial +886 901 2-in-1", "Dial [REDACTED]-in-1", "電話 +886 901 2-in-1", "電話 [REDACTED]-in-1"],
    ["1250-word", "Dial +886 1250-word", "Dial [REDACTED]-word", "電話 +886 1250-word", "電話 [REDACTED]-word"],
    ["3000K", "Dial +886 3000K", "Dial [REDACTED]K", "市話 +886 3000K", "市話 [REDACTED]K"],
    ["2600–3000K", "Call 2600–3000K", "Call [REDACTED]K", "電話 2600–3000K", "電話 [REDACTED]K"],
    ["0912345678K", "tel0912345678K", "tel[REDACTED]K", "手機0912345678K", "手機[REDACTED]K"],
    ["123456789É", "Dial +123456789É", "Dial [REDACTED]É", "市話 (02) 123456789É", "市話 [REDACTED]É"],
  ]],
  ["counting sequences", [
    ["12 11 10 9 8 7 6 5 4 3", "Call 12 11 10 9 8 7 6 5 4 3", "Call [REDACTED]",
      "電話 12 11 10 9 8 7 6 5 4 3", "電話 [REDACTED]"],
    ["07 08 09 10", "Dial +07 08 09 10", "Dial [REDACTED]", "電話 (02) 07 08 09 10", "電話 [REDACTED]"],
    ["19 18 17 16", "Phone: 19 18 17 16", "Phone: [REDACTED]", "電話 19 18 17 16", "電話 [REDACTED]"],
    ["1 2 3 4 5 6 7 8", "Call 1 2 3 4 5 6 7 8", "Call [REDACTED]", "電話 1 2 3 4 5 6 7 8", "電話 [REDACTED]"],
  ]],
  ["IP addresses and networks", [
    ["198.51.100.1", "Call 198.51.100.1", "Call [REDACTED]", "電話 198.51.100.1", "電話 [REDACTED]"],
    ["198.51.100.0/24", "Dial +198.51.100.0/24", "Dial [REDACTED]", "電話 (02) 198.51.100.0/24", "電話 [REDACTED]"],
    ["198.51.100.1-254", "Call 198.51.100.1-254", "Call [REDACTED]", "電話 198.51.100.1-254", "電話 [REDACTED]"],
    ["198.51.100.1-10 203.0.113.240-243", "Call 198.51.100.1-10 203.0.113.240-243", "Call [REDACTED]",
      "電話 198.51.100.1-10 203.0.113.240-243", "電話 [REDACTED]"],
  ]],
  ["numeric final domain labels", [
    ["node-sass@6.0.1", "Contact: node-sass@example.org", "Contact: [REDACTED]", "聯絡：node-sass@example.org", "聯絡：[REDACTED]"],
    ["build-tool@8.1.2", "Contact: build-tool@b", "Contact: [REDACTED]", "聯絡：build-tool@b", "聯絡：[REDACTED]"],
    ['"build agent"@6.0.1', 'Contact: "build agent"@example.org', "Contact: [REDACTED]",
      '聯絡："build agent"@example.org', "聯絡：[REDACTED]"],
    ["build@7", "Contact: build@a7", "Contact: [REDACTED]", "聯絡：build@a7", "聯絡：[REDACTED]"],
  ]],
  ["model identifiers", [
    ["model 07412268", "Call for model 07412268", "Call for model [REDACTED]", "電話 型號 07412268", "電話 型號 [REDACTED]"],
    ["型號：0123-4567", "Phone: model 0123-4567", "Phone: model [REDACTED]", "電話 型號：0123-4567", "電話 型號：[REDACTED]"],
    ["serial no. 0012-3456", "Call for serial no. 0012-3456", "Call for serial no. [REDACTED]",
      "電話 serial no. 0012-3456", "電話 serial no. [REDACTED]"],
    ["part ref: AB-0123-4567", "Phone: +0123-4567", "Phone: [REDACTED]",
      "市話 (02) 0123-4567", "市話 [REDACTED]"],
    ["SKU：012345678", "Phone: SKU 012345678", "Phone: SKU [REDACTED]", "電話 SKU：012345678", "電話 SKU：[REDACTED]"],
  ]],
];

const frozenControls = [
  ...["2345-6789", "2523-8765", "555–1234", "555.123.4567", "06.12.34.56.78", "(02) 2345-6789",
    "tel0912345678", "part-time 電話 0912345678"].flatMap(text => {
    const expected = text.replace(/^(tel|part-time 電話 )?.+$/u, "$1[REDACTED]");
    return [
      [text, expected],
      [`The listing says ${text}.`, `The listing says ${expected}.`],
      [`清單上寫著 ${text}。`, `清單上寫著 ${expected}。`],
    ];
  }),
  ...["a@b", "Focus@will", "Au@Ag", "4501–5000 ext. 42", "+01234.5678", "08 09 08 09",
    "256.51.100.1/24", "198.51.100.0/33", "2099-1000", "2100-2101", "1000–999"]
    .map(text => [text, "[REDACTED]"]),
  ["(0.00000002 BTC)", "(0.00000002 BTC)"],
  ["Call (0.00000002 BTC)", "Call [REDACTED] BTC)"],
  ["tracking 1Z999AA10123456784", "tracking 1Z999AA[REDACTED]"],
  ["FORM0263456-0000", "FORM[REDACTED]"],
  ["pkg@6.0.1+mail@example.org", "pkg@6.0.1[REDACTED]"],
];

const reportedSentences = [
  ...["會議 2026/12/7 下午三點", "2026/1/25", "2026-12-7", "2026.12.7", "12/7/2026", "2026/12/7-12/9",
    "2025/10-2026/3", "2026/12/07", "2026年12月7日", "2026/1/5", "訂單 12345678", "統編 12345675",
    "案號 2026-0012-77", "發票 AB-12345678", "1234567"].map(text => [text, text]),
  ["1234-5678", "[REDACTED]"],
  ["password is hunter2secret", "password is [REDACTED]"],
  ["密碼是 hunter2secret", "密碼是 [REDACTED]"],
  ["密碼: hunter2secret", "密碼: [REDACTED]"],
  ["密碼 hunter2secret", "密碼 [REDACTED]"],
];

const casesByGroup = [
  ...groups.map(([name, cases]) => [name, cases.flatMap(([text, english, englishMasked, chinese, chineseMasked]) => [
    [text, text],
    [`The notes say ${text} for this entry.`, `The notes say ${text} for this entry.`],
    [`這筆紀錄寫的是 ${text}。`, `這筆紀錄寫的是 ${text}。`],
    [english, englishMasked],
    [chinese, chineseMasked],
  ])]),
  ["privacy controls", frozenControls],
  ["reported sentences", reportedSentences],
];

export const contactPrecisionCases = casesByGroup.flatMap(([, cases]) => cases);

for (const [name, cases] of casesByGroup) {
  test(name, () => {
    for (const [text, expected] of cases) {
      assert.equal(maskMemoryText(text), expected, text);
      assert.equal(maskMemoryText(expected), expected, text);
      assert.equal(normalizeMemoryText(text), expected.normalize("NFKC").replace(/\s+/gu, " ").trim(), text);
    }
  });
}
