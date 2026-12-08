import assert from "node:assert/strict";
import test from "node:test";
import { appliedTextAtVersion } from "../src/raw-corrections/applied.mjs";

const original = "🦉 red";
const first = {
  correctionId: "first", version: 1, start: 3, end: 6, after: "blue",
  createdAtMs: 1, amends: null, state: "amended",
};
const withdrawal = {
  correctionId: "withdrawal", version: 2, start: 3, end: 6, after: "red",
  createdAtMs: 2, amends: first.correctionId, state: "withdrawn",
};
const invalid = { code: "invalid_input" };

for (const version of [0, 1, 2]) {
  test(`Replay at version ${version} rejects a withdrawal with different text`, () => {
    assert.throws(() => appliedTextAtVersion(original, [first, { ...withdrawal, after: "green" }], version), invalid);
  });
}

for (const version of [0, 1]) {
  test(`Replay at version ${version} rejects a withdrawal without an amendment target`, () => {
    const orphan = { ...withdrawal, version: 1, amends: null };
    assert.throws(() => appliedTextAtVersion(original, [orphan], version), invalid);
  });
}

test("Replay preserves the text at every version of a valid withdrawal", () => {
  assert.deepEqual([0, 1, 2].map(version => appliedTextAtVersion(original, [first, withdrawal], version)),
    [original, "🦉 blue", original]);
});
