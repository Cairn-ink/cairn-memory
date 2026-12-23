import assert from "node:assert/strict";
import { test } from "node:test";
import { MEMORY_MASK_RULES, prepareMemoryText, wholeDocumentTexts } from "../src/privacy/text.mjs";

test("a document is compared as a whole with what each version of the mask rules stored for it", () => {
  const [{ mask: maskV1 }] = MEMORY_MASK_RULES;
  const body = "The rent goes up (2026-12-30), call 0912-345-678.";
  const [before, now] = ["The rent goes up [REDACTED], call [REDACTED].", "The rent goes up (2026-12-30), call [REDACTED]."];
  assert.deepEqual([maskV1(body), prepareMemoryText(body)], [before, now]);
  for (const text of [body, `Rent\n\n${body}`]) {
    const texts = wholeDocumentTexts(text);
    for (const spelling of [body, before, now]) assert.ok(texts.includes(spelling), `${text}: ${spelling}`);
  }
  // Nothing to mask in the second version.
  assert.ok(wholeDocumentTexts("Dentist (2026-12-30).").includes("Dentist [REDACTED]."));
});
