import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, coreFingerprintLabels, userFingerprintKey } from "../src/privacy/fingerprint.mjs";
import { forgetPassageMatcher, readTimeMaskedPassageWithholding } from "../src/privacy/legacy-passages.mjs";
import { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts } from "../src/privacy/text.mjs";
import { createTextWithholding, readTimeMaskedTextWithholding } from "../src/privacy/withholds.mjs";

const scope = { owner: "owner", namespace: null };
const opening = "Quick update on the group order. The shop moved our pickup to 2026-09-20. The courier can call 0912-345-678. Here are the confirmed prices.";
const prices = ["$24.50", "$18.75", "$32.10", "$47.90"];

function message(count) {
  const details = Array.from({ length: count }, (_, index) => {
    const order = 4100 + index;
    const price = prices[index % prices.length];
    return [
      `Order ${order} is ${price}.`, `For ${order}, pay ${price}.`,
      `${order} came to ${price}.`, `${order} was ${price}.`,
    ][index % prices.length];
  });
  return [opening, ...details].join(" ");
}

test("keyless masked readers withhold a whole chat message across the work boundary", async () => {
  const capped = raw => maskedComparisonTexts(raw, undefined, KEYLESS_MASK_WORK_UNITS);
  let low = 15;
  let high = 160;
  assert.ok(capped(message(low))?.length);
  assert.equal(capped(message(high)), null);
  // Grow by entire order sentences and locate the adjacent messages at the cap.
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (capped(message(middle)) === null) high = middle;
    else low = middle;
  }
  const under = message(low);
  const over = message(high);
  assert.deepEqual([under.length, over.length], [1227, 1249]);
  assert.ok(capped(under)?.some(spelling => spelling.includes("[REDACTED]")));
  assert.equal(capped(over), null);

  const fingerprintKey = await userFingerprintKey("test signing key", scope.owner, coreFingerprintLabels);
  const saved = "The unrelated studio contact is [REDACTED].";
  const facts = [{
    ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "forget",
    text: { digests: [await coreDigest(saved)], maskedSpans: 1 },
  }];
  const keys = key => async () => ({ fingerprintKey: key });
  const originalText = await createTextWithholding(scope, facts, keys(null), false);
  const originalPassage = forgetPassageMatcher(scope, facts);
  const keylessText = await readTimeMaskedTextWithholding(scope, facts, keys(null));
  const keylessPassage = readTimeMaskedPassageWithholding(scope, facts);
  const keyedText = await readTimeMaskedTextWithholding(scope, facts, keys(fingerprintKey));
  const keyedPassage = readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey });

  for (const [raw, exhausted] of [[under, false], [over, true]]) {
    const spellings = maskedComparisonTexts(raw);
    assert.ok(spellings.length > 0);
    const uncapped = [await originalText(spellings), spellings.some(originalPassage)];
    assert.deepEqual(uncapped, [false, false]);
    assert.deepEqual([await keylessText([raw]), keylessPassage(raw)], exhausted ? [true, true] : uncapped);
    assert.deepEqual([await keyedText([raw]), keyedPassage(raw)], uncapped);
  }
});
