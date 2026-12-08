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
  ...["12345678", "預算 12000000 元", "Date 20261202", "ID 12345678", "USD 12345678", "１２３４５６７８",
    "訂單 1234-5678", "統編 12345675", "案號 2026-0012-77", "發票 AB-12345678", "ISBN 978-986-123-456-7",
    "order #452188341190", "invoice INV-20261207", "order ref: 4521-8834-1190", "訂單編號 2026-1201-8841",
    "統一編號 0123-4567", "發票號碼：AB-01234567", "案號是 0123-4567", "訂單號 0123-4567",
    "order number is 0123-4567", "invoice no. 0123-4567", "invoice id: TEST-01234567",
    "訂單號碼是 12345678"].map(text => [text, text]),
  ["電話 23456789", "電話 [REDACTED]"],
  ["tel 12345678", "tel [REDACTED]"],
  ["call me at 91234567", "call me at [REDACTED]"],
  ["聯絡 96145085", "聯絡 [REDACTED]"],
  ["Contact: 91234567", "Contact: [REDACTED]"],
  ["my number is 91234567", "my number is [REDACTED]"],
  ["我的號碼是 91234567", "我的號碼是 [REDACTED]"],
  ["05550188", "[REDACTED]"],
  ["訂單 0912-345-678", "訂單 [REDACTED]"],
  ["order 0912345678", "order [REDACTED]"],
  ["訂單電話 0912345678", "訂單電話 [REDACTED]"],
  ["order phone 23456789", "order phone [REDACTED]"],
  ["invoice INV-0912 345 678", "invoice INV-[REDACTED]"],
  ["訂單 ＋８８６ ２ ２３４５６７８９", "訂單 [REDACTED]"],
  ["order +12345678", "order [REDACTED]"],
  ["invoice ABCDE-01234567", "invoice ABCDE-[REDACTED]"],
  ["order 1234-5678; tel: 12345678", "order 1234-5678; tel: [REDACTED]"],
];

for (const [text, expected] of cases) {
  test(text, () => checkMask(text, expected));
}

const boundaryCases = [
  ["訂單 12345 0912345678", "訂單 12345 [REDACTED]"],
  ["order #12345 0912-345-678", "order #12345 [REDACTED]"],
  ["Order 12345678 202-555-0143", "Order 12345678 [REDACTED]"],
  ["統編 12345675 02-2345-6789", "統編 12345675 [REDACTED]"],
  ["發票 AB-12345678 0912345678", "發票 AB-12345678 [REDACTED]"],
  ["訂單 12345\n0912-345-678", "訂單 12345 [REDACTED]"],
  ["訂單 4521 (0912-345-678)", "訂單 4521 [REDACTED]"],
  ["訂單 0912-345-678 2 件", "訂單 [REDACTED] 件"],
  ["訂單 0912345678 0933555072", "訂單 [REDACTED]"],
  ["訂單電話 23456789", "訂單電話 [REDACTED]"],
  ["電話支援 訂單 12345678", "電話支援 訂單 12345678"],
  ...["電話號碼 ", "電話號碼是 ", "Tel. ", "Tel.: ", "聯絡方式：", "聯絡號碼 ",
    "電話（公司）：", "phones: ", "cellphone ", "phone=", "phone_number: ", "Phone - ",
    "phone ext. 備用 ", "phone no. 備用 "].map(prefix =>
    [`${prefix}23456789`, `${prefix.normalize("NFKC")}[REDACTED]`]),
  ...["手機號碼 ", "手機號碼是", "手機號碼：", "手機為 ", "Contact me at ", "call me on ",
    "call him at ", "WhatsApp me at "].map(prefix =>
    [`${prefix}91234567`, `${prefix.normalize("NFKC")}[REDACTED]`]),
  ["電話「23456789」", "電話「[REDACTED]」"],
  ['"phone": "23456789"', '"phone": "[REDACTED]"'],
  ["電話 23456789 或 23456780", "電話 [REDACTED] 或 [REDACTED]"],
  ["call 91234567 or 98765432", "call [REDACTED] or [REDACTED]"],
  ["23456789 ext. 42", "[REDACTED]"],
  ["preorder 0123-4567", "preorder [REDACTED]"],
  ["orderly 0123-4567", "orderly [REDACTED]"],
  ["megaphone 23456789", "megaphone 23456789"],
  ["phonetic 23456789", "phonetic 23456789"],
  ["0234567", "[REDACTED]"],
  ["1234567", "1234567"],
  ...["。", "!", "?", ";", "."].map(mark =>
    [`phone${mark} 23456789`, `phone${mark} 23456789`]),
  [`phone ${"a".repeat(23)} 23456789`, `phone ${"a".repeat(23)} [REDACTED]`],
  [`phone ${"a".repeat(24)} 23456789`, `phone ${"a".repeat(24)} 23456789`],
];

for (const [text, expected] of boundaryCases) {
  test(`checks both masking paths for ${JSON.stringify(text)}`, () => checkNormalized(text, expected));
}

test("checks the phone clause across a line break", () => {
  const input = "phone\n23456789";
  assert.equal(maskMemoryText(input), input);
  assert.equal(maskMemoryText(maskMemoryText(input)), input);
  assert.equal(normalizeMemoryText(input), "phone [REDACTED]");
  assert.equal(normalizeMemoryText(normalizeMemoryText(input)), "phone [REDACTED]");
});
