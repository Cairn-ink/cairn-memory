import assert from "node:assert/strict";
import test from "node:test";
import { appliedTextAtVersion } from "../src/raw-corrections/applied.mjs";

const original = "abc";
const first = { version: 1, correctionId: "one", start: 0, end: 1, after: "x", createdAtMs: 0, amends: null, state: "active" };

test("Raw correction history rejects a gap even when rebuilding version zero", () => {
  assert.throws(() => appliedTextAtVersion(original, [{ ...first, version: 2 }], 0), { code: "invalid_input" });
});

test("Raw correction history rejects requested versions beyond the stored steps", () => {
  assert.throws(() => appliedTextAtVersion(original, [first], 2), { code: "invalid_input" });
});

test("Raw correction history rejects an amendment to a step that is no longer active", () => {
  const second = { ...first, version: 2, correctionId: "two", after: "y", amends: first.correctionId };
  const third = { ...first, version: 3, correctionId: "three", after: "z", amends: first.correctionId };
  const history = [{ ...first, state: "amended" }, second, third];
  assert.throws(() => appliedTextAtVersion(original, history, 2), { code: "invalid_input" });
});
