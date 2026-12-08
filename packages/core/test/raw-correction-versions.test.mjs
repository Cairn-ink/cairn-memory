import assert from "node:assert/strict";
import { test } from "node:test";
import * as applied from "../src/raw-corrections/applied.mjs";

const step = { correctionId: "a", start: 0, end: 1, after: "x", createdAtMs: 1, amends: null, state: "active" };
const invalid = { code: "invalid_input" };

test("write validation rejects invalid step versions", () => {
  for (const version of [undefined, 0, -1, 1.5, Infinity, "1"]) {
    assert.throws(() => applied.applyCorrectionStep("a", [], { ...step, version }), invalid);
  }
  assert.equal(applied.applyCorrectionStep("a", [], { ...step, version: 1 }), "x");
});

test("replay rejects invalid and duplicate step versions", () => {
  for (const version of [undefined, 0, -1, 1.5, Infinity, "1"]) {
    assert.throws(() => applied.appliedTextAtVersion("a", [{ ...step, version }], 1), invalid);
  }
  assert.throws(() => applied.appliedTextAtVersion("ab", [
    { ...step, version: 1 }, { ...step, correctionId: "b", start: 1, end: 2, version: 1 },
  ], 1), invalid);
});
