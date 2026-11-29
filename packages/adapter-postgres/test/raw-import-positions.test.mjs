import assert from "node:assert/strict";
import test from "node:test";
import { copyWithheldPositions } from "../src/raw-import.mjs";

test("Raw import accepts forgotten positions and returns the withheld positions", () => {
  assert.deepEqual(copyWithheldPositions({ withheld: [0], forgotten: [0] }, 2), new Set([0]));
});

test("Raw import rejects invalid forgotten positions and extra options", () => {
  const invalid = [
    { withheld: [1], forgotten: [0] },
    { withheld: [0, 1], forgotten: [2] },
    { withheld: [0, 1], forgotten: [-1] },
    { withheld: [0, 1], forgotten: [0, 0] },
    { withheld: [0, 1], forgotten: [0.5] },
    { withheld: [0, 1], forgotten: ["0"] },
    { withheld: [0], forgotten: new Set([0]) },
    { withheld: [0], get forgotten() { assert.fail("The accessor must not run"); } },
    Object.assign(Object.create({ forgotten: [0] }), { withheld: [0] }),
    { withheld: [0], forgotten: [0], extra: true },
  ];
  for (const options of invalid) {
    assert.throws(() => copyWithheldPositions(options, 2), { code: "invalid_input" });
  }
});
