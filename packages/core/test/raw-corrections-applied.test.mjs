import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCorrectionStep, rebuildAppliedText } from "../src/raw-corrections/applied.mjs";

const invalid = { code: "invalid_input" };

test("rebuild uses original UTF-16 offsets independent of input order", () => {
  const original = "a😀bcde";
  const first = { start: 1, end: 3, after: "wonder" };
  const last = { start: 4, end: 7, after: "🐈" };
  assert.equal(rebuildAppliedText(original, [last, first]), "awonderb🐈");
  assert.equal(rebuildAppliedText(original, [first, last]), "awonderb🐈");
  assert.equal(rebuildAppliedText(original, []), original);
});

test("rebuild rejects overlap, invalid bounds and surrogate-pair boundaries", () => {
  for (const [start, end] of [[1, 2], [2, 3], [0, 5], [-1, 1], [1, 1], [0, 1.5]]) {
    assert.throws(() => rebuildAppliedText("a😀b", [{ start, end, after: "x" }]), invalid);
  }
  assert.throws(() => rebuildAppliedText("abc", [
    { start: 0, end: 2, after: "x" }, { start: 1, end: 3, after: "y" },
  ]), invalid);
  assert.equal(rebuildAppliedText("ab", [
    { start: 0, end: 1, after: "x" }, { start: 1, end: 2, after: "y" },
  ]), "xy");
});

test("rebuild enforces both active count and replacement length in UTF-16 units", () => {
  const spans = Array.from({ length: 201 }, (_, start) => ({ start, end: start + 1, after: "x" }));
  const original = "a".repeat(201);
  assert.equal(rebuildAppliedText(original, spans.slice(0, 200)), "x".repeat(200) + "a");
  assert.throws(() => rebuildAppliedText(original, spans), invalid);
  for (const after of ["", "😀".repeat(500) + "x"]) {
    assert.throws(() => rebuildAppliedText("a", [{ start: 0, end: 1, after }]), invalid);
  }
  assert.equal(rebuildAppliedText("a", [{ start: 0, end: 1, after: "😀".repeat(500) }]).length, 1000);
});

test("step validation amends an active span without mutating history", () => {
  const first = { correctionId: "a", start: 1, end: 3, after: "x", createdAtMs: 1, amends: null, state: "active", version: 1 };
  const next = { ...first, correctionId: "b", createdAtMs: 2, amends: "a", version: 2 };
  assert.equal(applyCorrectionStep("abcd", [first], { ...next, after: "y" }), "ayd");
  assert.equal(applyCorrectionStep("abcd", [first], { ...next, after: "bc", state: "withdrawn" }), null);
  assert.equal(first.state, "active");
  assert.throws(() => applyCorrectionStep("abcd", [first], { ...next, after: "bc" }), invalid);
  assert.throws(() => applyCorrectionStep("abcd", [{ ...first, state: "amended" }], next), invalid);
});
