import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareMemoryText } from "../src/privacy/text.mjs";

test("an unmarked phone is masked separately from a following number glued to letters", () => {
  for (const [input, expected] of [
    ["Amy 0912345678 3pm", "Amy [REDACTED] 3pm"],
    ["Dr. Lin's clinic 02-2345-6789 9am-5pm", "Dr. Lin's clinic [REDACTED] 9am-5pm"],
    ["John 555-123-4567 2nd line", "John [REDACTED] 2nd line"],
    ["陳小姐 0912345678 24hr", "陳小姐 [REDACTED] 24hr"],
    ["王先生 0912345678 2F-1", "王先生 [REDACTED] 2F-1"],
    ["Wang: 0912 345 678 (2x/week)", "Wang: [REDACTED] (2x/week)"],
    ["Amy 0912345678 3.5km", "Amy [REDACTED] 3.5km"],
    ["Dell Inspiron 15 5000 2-in-1", "Dell Inspiron 15 5000 2-in-1"],
  ]) {
    assert.equal(prepareMemoryText(input), expected, input);
  }
});

test("phone pairs with more than four digits per side are masked", () => {
  for (const [input, expected] of [
    ["Mom's number changed from 0911222333 to 0912345678", "Mom's number changed from [REDACTED] to [REDACTED]"],
    ["her number is 0911222333 to 0912345678", "her number is [REDACTED] to [REDACTED]"],
    ["Amy 0912345678 – 0933123456", "Amy [REDACTED]"],
    ["70123–81234", "[REDACTED]"],
    ["09123–45678", "[REDACTED]"],
    ["1791–1804", "1791–1804"],
  ]) {
    assert.equal(prepareMemoryText(input), expected, input);
  }
});
